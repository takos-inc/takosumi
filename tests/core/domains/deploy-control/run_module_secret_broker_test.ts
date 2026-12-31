// takos-secret-scan: synthetic — test values are disposable fixtures.
import { expect, test } from "bun:test";
import type { PlanRun } from "../../../../contract/internal-deploy-control-api.ts";
import type { Capsule } from "../../../../contract/capsules.ts";
import type { InstallConfig } from "../../../../contract/install-configs.ts";
import type { CapsuleOwnership } from "../../../../core/domains/app-ownership/store.ts";
import { installConfigSuccessorDigest } from "../../../../core/domains/capsules/repository_re_adoption.ts";
import { PhaseMintBundle, type ConnectionVault } from "../../../../core/adapters/vault/mod.ts";
import type { ResolvedCapsuleProviderBinding } from "../../../../core/domains/connections/mod.ts";
import { RunCredentialBroker } from "../../../../core/domains/deploy-control/run_credential_broker.ts";
import type { ModuleSecretMaterial } from "../../../../core/domains/deploy-control/module_secret_material.ts";
import {
  planRunExecutionInputsDigestMaterial,
  type OpenTofuControlStore,
  type PlanRunInputs,
} from "../../../../core/domains/deploy-control/store.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import {
  generateOpenTofuChildModuleRoot,
  MODULE_SECRET_VARIABLE,
} from "../../../../lib/rootgen/src/mod.ts";

const names = ["admin_token", "signing_key"];
const plaintext = {
  admin_token: "admin-secret-strong-1234",
  signing_key: "signing-secret-strong-5678",
};

async function fixture(options: {
  readonly operation?: "create" | "destroy";
  readonly withDescriptor?: boolean;
  readonly tamperRoot?: boolean;
  readonly owner?: string;
  readonly generation?: string;
  readonly withMaterial?: boolean;
  readonly transferDuringOpen?: boolean;
  readonly removeDeclaration?: boolean;
  readonly withProvider?: boolean;
  readonly configNames?: readonly string[];
  readonly configModulePath?: string;
  readonly snapshotSourceId?: string;
  readonly configGeneration?: string;
  readonly rotateDuringOpen?: boolean;
  readonly ownershipEpoch?: number;
  readonly managementEpoch?: number;
  readonly generationOwner?: string;
  readonly generationOwnershipEpoch?: number;
  readonly generationManagementEpoch?: number;
  readonly tamperGenerationSeal?: boolean;
} = {}) {
  const calls: string[] = [];
  const ownershipEpoch = options.ownershipEpoch ??
    (options.owner === "owner_two" || options.configGeneration !== undefined ? 3 : 0);
  const managementEpoch = options.managementEpoch ?? (ownershipEpoch === 0 ? 0 : 1);
  const capsule = {
    id: "cap_secret",
    workspaceId: "workspace_secret",
    sourceId: "src_secret",
    installConfigId: "cfg_secret",
    environment: "production",
    status: "active",
  } as Capsule;
  const config = {
    id: "cfg_secret",
    workspaceId: capsule.workspaceId,
    modulePath: options.configModulePath ?? ".",
    moduleSecretNames: options.removeDeclaration ? undefined : options.configNames ?? names,
    ...(options.configGeneration !== undefined
      ? { moduleSecretGeneration: options.configGeneration }
      : {}),
  } as InstallConfig;
  const ownership = {
    capsuleId: capsule.id,
    ownerAccountId: options.owner ?? "owner_one",
    ownershipEpoch,
    managementState: "active",
    managementEpoch,
    storageRoot: "apps/cap_secret",
  } as CapsuleOwnership;
  const descriptor = {
    contract: "takosumi.dispatch-runtime-inputs/v1" as const,
    variableName: MODULE_SECRET_VARIABLE,
    providerInstance: "takosumi.module-secrets/v1",
    names: ["INPUT_00", "INPUT_01"],
    nonce: "nonce_v1",
    profileDigest: "sha256:profile",
  };
  const root = generateOpenTofuChildModuleRoot({
    rootProviderRequirements: [],
    inputs: {},
    outputAllowlist: {},
    moduleSecretNames: names,
  });
  const inputs: PlanRunInputs = {
    planRunId: "plan_secret",
    variables: {},
    generatedRoot: options.tamperRoot
      ? { files: { ...root.files, "main.tf": "module \"child\" {}" } }
      : root,
    runtimeInputs: options.withDescriptor === false ? [] : [descriptor],
  };
  const planRun = {
    id: inputs.planRunId,
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    capsuleContext: {
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      environment: "production",
    },
    source: { kind: "git", url: "https://example.invalid/repo.git", modulePath: "." },
    sourceSnapshotId: "snap_secret",
    operation: options.operation ?? "create",
    ownershipEpoch,
    capsuleExecutionAuthorityEpoch: 1,
    requiredProviders: options.withProvider
      ? ["registry.opentofu.org/cloudflare/cloudflare"]
      : [],
    variablesDigest: await stableJsonDigest({}),
    executionInputsDigest: await stableJsonDigest(planRunExecutionInputsDigestMaterial(inputs)),
  } as PlanRun;
  const generationConfig = options.configGeneration ? {
    ...config,
    id: options.configGeneration,
    internal: { reason: "per_install_overrides", reAdoption: {
      capsuleId: capsule.id,
      previousOwnerAccountId: options.generationOwner ?? "owner_one",
      previousOwnershipEpoch: options.generationOwnershipEpoch ?? 3,
      previousManagementEpoch: options.generationManagementEpoch ?? 1,
      derivedTargetDigest: "",
    } },
  } as InstallConfig : undefined;
  const sealedGenerationConfig = generationConfig && {
    ...generationConfig,
    internal: {
      ...generationConfig.internal!,
      reAdoption: {
        ...generationConfig.internal!.reAdoption!,
        derivedTargetDigest: options.tamperGenerationSeal
          ? `sha256:${"0".repeat(64)}`
          : await installConfigSuccessorDigest(generationConfig),
      },
    },
  };
  let opened = false;
  const store = {
    getCapsule: async () => capsule,
    getInstallConfig: async (id: string) => {
      if (id === options.configGeneration && id !== config.id) return sealedGenerationConfig;
      return options.rotateDuringOpen && opened
        ? { ...config, moduleSecretGeneration: "cfg_after_open" }
        : config;
    },
    getCapsuleExecutionAuthorityEpoch: async () => 1,
    getSourceSnapshot: async () => ({
      id: "snap_secret",
      workspaceId: capsule.workspaceId,
      sourceId: options.snapshotSourceId ?? capsule.sourceId,
      url: "https://example.invalid/repo.git",
      resolvedCommit: "abcdef0123456789abcdef0123456789abcdef01",
    }),
    getSecretBlob: async () => options.removeDeclaration ? { id: "sealed_previous" } : undefined,
    getPlanRunInputs: async () => inputs,
    hasRetiredDependenciesForConsumer: async () => false,
    getApplyRun: async () => undefined,
    putCredentialMintEvent: async () => {},
  } as unknown as OpenTofuControlStore;
  const material = {
    describe: async (scope: { readonly ownerAccountId: string; readonly generation?: string }) => {
      calls.push(`describe:${scope.ownerAccountId}${scope.generation ? `:${scope.generation}` : ""}`);
      if (scope.ownerAccountId !== "owner_one") throw new TypeError("sealed owner changed");
      return { nonce: options.generation ?? descriptor.nonce, profileDigest: descriptor.profileDigest };
    },
    describeForDestroy: async (scope: { readonly generation?: string }) => {
      calls.push(`describeForDestroy${scope.generation ? `:${scope.generation}` : ""}`);
      return { ownerAccountId: "owner_original", nonce: options.generation ?? descriptor.nonce, profileDigest: descriptor.profileDigest };
    },
    open: async (scope: { readonly ownerAccountId: string }) => {
      calls.push(`open:${scope.ownerAccountId}`);
      opened = true;
      return plaintext;
    },
  } as unknown as ModuleSecretMaterial;
  const binding = {
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    materialization: "static",
    connection: {
      id: "conn_cloudflare",
      workspaceId: capsule.workspaceId,
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      scope: "workspace",
      status: "active",
      materialization: "static",
      envNames: ["CLOUDFLARE_API_TOKEN"],
    },
  } as ResolvedCapsuleProviderBinding;
  const vault = {
    mintForCapsuleProviderBindings: async () => new PhaseMintBundle(
      { env: { CLOUDFLARE_API_TOKEN: "provider-secret-strong" } },
      [],
      [{
        provider: binding.provider,
        connectionId: binding.connection.id,
        temporary: true,
        ttlEnforced: true,
      }],
    ),
  } as unknown as ConnectionVault;
  let ownershipReads = 0;
  const broker = new RunCredentialBroker({
    store,
    appOwnership: { getOwnership: async () => {
      ownershipReads += 1;
      return options.transferDuringOpen && ownershipReads > 1
        ? { ...ownership, ownerAccountId: "owner_two", ownershipEpoch: 4 }
        : ownership;
    } },
    now: () => 0,
    newId: () => "unused",
    resolveRunProviderBindings: async () => options.withProvider ? [binding] : [],
    policyForPlanRun: async () => undefined,
    runtimeInputsForPlanRun: async () => inputs.runtimeInputs,
    ...(options.withMaterial === false ? {} : { moduleSecretMaterial: material }),
    ...(options.withProvider ? { vault } : {}),
  });
  return { broker, planRun, calls, store, inputs, ownership };
}

test("provider-free Plan, refresh Apply and Destroy carry only aliased FIFO inputs", async () => {
  for (const [operation, phase, ownerCall] of [
    ["create", "plan", "describe:owner_one"],
    ["create", "apply", "describe:owner_one"],
    ["destroy", "plan", "describeForDestroy"],
    ["destroy", "destroy", "describeForDestroy"],
  ] as const) {
    const { broker, planRun, calls } = await fixture({ operation });
    const run = operation === "create" ? { ...planRun, refreshOnly: true as const } : planRun;
    const credentials = await broker.mintRunCredentials(run, phase, "audit_secret");
    expect(credentials?.env).toEqual({});
    expect(credentials?.manifest.bindings).toEqual([]);
    expect(credentials?.runtimeInputs).toEqual([{
      variableName: MODULE_SECRET_VARIABLE,
      names: ["INPUT_00", "INPUT_01"],
      values: { INPUT_00: plaintext.admin_token, INPUT_01: plaintext.signing_key },
    }]);
    expect(calls).toEqual([ownerCall, `open:${operation === "destroy" ? "owner_original" : "owner_one"}`]);
  }
});

test("module material is never opened for release or absent runner wiring", async () => {
  const { broker, planRun, calls } = await fixture();
  expect(await broker.mintReleaseCommandCredentials(planRun, "apply", "release_secret")).toBeUndefined();
  expect(calls).toEqual([]);
  const missing = await fixture({ withDescriptor: false });
  await expect(missing.broker.mintRunCredentials(missing.planRun, "plan", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_wiring_changed" } });
  expect(missing.calls).toEqual([]);
  const unbound = await fixture({ removeDeclaration: true, withDescriptor: false });
  await expect(unbound.broker.mintRunCredentials(unbound.planRun, "plan", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_wiring_changed" } });
  expect(unbound.calls).toEqual([]);
});

test("missing material, rotated generation and altered root fail before plaintext opens", async () => {
  for (const options of [
    { withMaterial: false },
    { generation: "nonce_v2" },
    { tamperRoot: true },
    { configNames: ["admin_token", "wrong_key"] },
    { configModulePath: "other" },
    { snapshotSourceId: "src_other" },
  ]) {
    const { broker, planRun, calls } = await fixture(options);
    await expect(broker.mintRunCredentials(planRun, "apply", "audit_secret"))
      .rejects.toMatchObject({ code: "failed_precondition" });
    expect(calls.some((call) => call.startsWith("open:"))).toBe(false);
  }
});

test("ownership epoch changes deny the secret before material read", async () => {
  const { broker, planRun, calls } = await fixture();
  await expect(broker.mintRunCredentials({ ...planRun, ownershipEpoch: 2 }, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(calls).toEqual([]);
});

test("owner transfer blocks ordinary runs; authorized destroy uses sealed original owner", async () => {
  const transferred = await fixture({ owner: "owner_two" });
  await expect(transferred.broker.mintRunCredentials(transferred.planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(transferred.calls).toEqual([]);
  const destroy = await fixture({ owner: "owner_two", operation: "destroy" });
  const credentials = await destroy.broker.mintRunCredentials(destroy.planRun, "destroy", "audit_secret");
  expect(credentials?.runtimeInputs?.[0]?.values).toEqual({
    INPUT_00: plaintext.admin_token,
    INPUT_01: plaintext.signing_key,
  });
  expect(destroy.calls).toEqual(["describeForDestroy", "open:owner_original"]);
});

test("transfer during material read refuses delivery after opening", async () => {
  const { broker, planRun, calls } = await fixture({ transferDuringOpen: true });
  await expect(broker.mintRunCredentials(planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(calls).toEqual(["describe:owner_one", "open:owner_one"]);
});

test("generation change during material read refuses delivery after opening", async () => {
  const { broker, planRun, calls } = await fixture({
    configGeneration: "cfg_before_open",
    rotateDuringOpen: true,
  });
  await expect(broker.mintRunCredentials(planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(calls).toEqual(["describe:owner_one:cfg_before_open", "open:owner_one"]);
});

test("provider credential and module secret share only the transient dispatch bundle", async () => {
  const { broker, planRun } = await fixture({ withProvider: true });
  const credentials = await broker.mintRunCredentials(planRun, "apply", "audit_secret");
  expect(credentials?.env).toEqual({ CLOUDFLARE_API_TOKEN: "provider-secret-strong" });
  expect(credentials?.manifest.bindings.map((entry) => entry.providerSource)).toEqual([
    "registry.opentofu.org/cloudflare/cloudflare",
  ]);
  expect(credentials?.runtimeInputs?.[0]?.values).toEqual({
    INPUT_00: plaintext.admin_token,
    INPUT_01: plaintext.signing_key,
  });
  expect(JSON.stringify(credentials?.manifest)).not.toContain(plaintext.admin_token);
});

test("a reviewed replacement uses its exact sealed generation in each Run phase", async () => {
  for (const [operation, phase, prefix] of [
    ["create", "plan", "describe:owner_one"],
    ["create", "apply", "describe:owner_one"],
    ["destroy", "plan", "describeForDestroy"],
    ["destroy", "destroy", "describeForDestroy"],
  ] as const) {
    const { broker, planRun, calls } = await fixture({ operation, configGeneration: "cfg_secret_rotation" });
    const credentials = await broker.mintRunCredentials(planRun, phase, "audit_secret");
    expect(credentials?.runtimeInputs?.[0]?.values).toEqual({
      INPUT_00: plaintext.admin_token,
      INPUT_01: plaintext.signing_key,
    });
    expect(calls[0]).toBe(`${prefix}:cfg_secret_rotation`);
  }
});

test("destroy material cannot be minted for the wrong execution phase", async () => {
  const destroy = await fixture({ operation: "destroy", configGeneration: "cfg_secret_rotation" });
  await expect(destroy.broker.mintRunCredentials(destroy.planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_wiring_changed" } });
  expect(destroy.calls).toEqual([]);
  const update = await fixture({ configGeneration: "cfg_secret_rotation" });
  await expect(update.broker.mintRunCredentials(update.planRun, "destroy", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_wiring_changed" } });
  expect(update.calls).toEqual([]);
});

test("an empty generation cannot fall back to the initial sealed value", async () => {
  const { broker, planRun, calls } = await fixture({ configGeneration: "" });
  await expect(broker.mintRunCredentials(planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_wiring_changed" } });
  expect(calls).toEqual([]);
});

test("returning original owner cannot reuse a seal from an older authority epoch", async () => {
  const initial = await fixture({ ownershipEpoch: 4, managementEpoch: 2 });
  await expect(initial.broker.mintRunCredentials(initial.planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(initial.calls).toEqual([]);

  const replacement = await fixture({
    configGeneration: "cfg_secret_rotation",
    ownershipEpoch: 5,
    managementEpoch: 2,
    generationOwnershipEpoch: 3,
    generationManagementEpoch: 1,
  });
  await expect(replacement.broker.mintRunCredentials(replacement.planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(replacement.calls).toEqual([]);
});

test("a changed origin receipt cannot authorize an ordinary generation", async () => {
  const { broker, planRun, calls } = await fixture({
    configGeneration: "cfg_secret_rotation",
    tamperGenerationSeal: true,
  });
  await expect(broker.mintRunCredentials(planRun, "apply", "audit_secret"))
    .rejects.toMatchObject({ details: { reason: "module_secret_material_unavailable" } });
  expect(calls).toEqual([]);
});
