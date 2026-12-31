// takos-secret-scan: synthetic — fixture values and crypto key are disposable.
import { expect, test } from "bun:test";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { InMemoryAppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import { CapsulesService } from "../../../../core/domains/capsules/mod.ts";
import { applyExpectedGuardFromPlanRun, OpenTofuController } from "../../../../core/domains/deploy-control/mod.ts";
import type { OpenTofuApplyJob, OpenTofuPlanJob, OpenTofuRunner } from "../../../../core/domains/deploy-control/mod.ts";
import { createModuleSecretMaterial, moduleSecretOwnerRef } from "../../../../core/domains/deploy-control/module_secret_material.ts";
import { publicPlanRun } from "../../../../core/domains/deploy-control/projection.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import { MODULE_SECRET_VARIABLE } from "../../../../lib/rootgen/src/mod.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY, fixtureExecutionEvidence } from "../../../helpers/deploy-control/model_fixture.ts";
import type { InstallConfig } from "takosumi-contract/install-configs";
import type { SourceSnapshot } from "takosumi-contract/sources";

const NOW = "2026-12-30T00:00:00.000Z";
const WORKSPACE = "ws_secret_journey";
const SOURCE = "src_secret_journey";
const SNAPSHOT = "snap_secret_journey";
const CAPSULE = "cap_secret_journey";
const OWNER = "user_secret_journey";
const VALUE = "synthetic-access-passcode-0123456789";
const DIGEST = `sha256:${"a".repeat(64)}`;
const PROVIDER = "registry.opentofu.org/example/service";
// Vyline's Edge v2 install uses this required sensitive ephemeral variable.
// The synthetic provider is the external boundary; production authority and
// secret delivery below are real service, store, RunEngine and broker code.
const HCL = `terraform {
  required_providers {
    service = {
      source = "example/service"
      version = "= 1.0.0"
    }
  }
}

variable "access_passcode" {
  type      = string
  sensitive = true
  ephemeral = true
}

provider "service" {
  access_passcode = var.access_passcode
}

data "service_connection" "ready" {}

output "launch_url" {
  value = "https://service.example.test"
}
`;

test("confirmed ephemeral input is sealed at install and delivered only to the guarded Plan and Apply", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const boundary = new PartitionedSecretBoundaryCrypto({
    globalPassphrase: crypto.randomUUID() + crypto.randomUUID(),
  });
  const moduleSecretMaterial = createModuleSecretMaterial({ store, crypto: boundary, clock: () => new Date(NOW) });
  await store.putWorkspace({
    id: WORKSPACE, handle: "secret-journey", displayName: "Secret journey",
    type: "personal", ownerUserId: OWNER, createdAt: NOW, updatedAt: NOW,
  });
  await store.putSource({
    id: SOURCE, workspaceId: WORKSPACE, name: "service", url: "https://example.test/service.git",
    defaultRef: "main", defaultPath: ".", status: "active", createdAt: NOW, updatedAt: NOW,
    hookSecretHash: "fixture", autoSync: false,
  });
  const manifest = {
    apiVersion: "takosumi.com/v1" as const, kind: "Repository" as const,
    install: { modules: { ".": { inputs: [{
      name: "access_passcode", type: "string" as const, required: true, secret: true,
      source: { kind: "user" as const }, label: { en: "Access passcode" },
    }] } } },
  };
  const snapshot: SourceSnapshot = {
    id: SNAPSHOT, origin: "git", workspaceId: WORKSPACE, sourceId: SOURCE,
    url: "https://example.test/service.git", ref: "main", resolvedCommit: "b".repeat(40),
    path: ".", archiveRef: "fixture://source", archiveDigest: DIGEST, archiveSizeBytes: 100,
    fetchedByRunId: "sync_secret_journey", fetchedAt: NOW,
    repositoryManifest: { status: "present", digest: DIGEST, document: manifest },
  };
  await store.putSourceSnapshot(snapshot);
  const config: InstallConfig = {
    id: "cfg_secret_journey", workspaceId: WORKSPACE, name: "service", modulePath: ".",
    variableMapping: {}, moduleSecretNames: ["access_passcode"], outputAllowlist: {}, policy: {},
    internal: { reason: "per_install_overrides", sourceSnapshotId: SNAPSHOT, repositoryInstallUxDigest: DIGEST },
    createdAt: NOW, updatedAt: NOW,
  };
  const analysis = analyzeOpenTofuCapsuleFiles({
    sourceId: SOURCE, sourceSnapshot: snapshot, files: [{ path: "main.tf", text: HCL }], policy: config.policy,
  });
  expect(analysis.rootModuleVariableDeclarations).toContainEqual({
    name: "access_passcode", type: "string", hasDefault: false, sensitive: true, ephemeral: true,
  });
  expect(analysis.rootProviderRequirements).toContainEqual({
    source: PROVIDER, moduleLocalName: "service", version: "1.0.0",
  });
  expect(analysis.dataSources).toEqual([{ type: "service_connection", allowed: true }]);
  await store.putCapsuleCompatibilityReport({
    id: "caprep_secret_journey", sourceId: SOURCE, capsuleId: CAPSULE,
    sourceSnapshotId: SNAPSHOT, modulePath: ".", level: analysis.level,
    findings: analysis.findings, providerPackages: analysis.providerPackages,
    rootProviderRequirements: analysis.rootProviderRequirements, resources: analysis.resources,
    dataSources: analysis.dataSources, provisioners: analysis.provisioners,
    rootModuleVariables: analysis.rootModuleVariables,
    rootModuleVariableDeclarations: analysis.rootModuleVariableDeclarations,
    rootModuleOutputs: analysis.rootModuleOutputs, createdAt: NOW,
  });
  const service = new CapsulesService({ store, moduleSecretMaterial, now: () => new Date(NOW),
    newId: (prefix) => `${prefix}_secret_journey` });
  const created = await service.createCapsuleInitialAuthority({
    workspaceId: WORKSPACE, capsuleId: CAPSULE, providerBindingSetId: "pbind_secret_journey",
    name: "service", environment: "production", sourceId: SOURCE,
    installingPrincipalId: OWNER, ownerAccountId: OWNER, installConfig: config,
    moduleSecretValues: { access_passcode: VALUE }, providerBindings: [],
  });
  expect(created.replayed).toBe(false);
  const blob = await store.getSecretBlob(moduleSecretOwnerRef(CAPSULE));
  expect(blob).toBeDefined();
  expect(JSON.stringify([created, await store.getInstallConfig(config.id), blob])).not.toContain(VALUE);

  const observed: { plan?: OpenTofuPlanJob; apply?: OpenTofuApplyJob } = {};
  const runner: OpenTofuRunner = {
    plan: async (job) => {
      observed.plan = job;
      return {
        planDigest: DIGEST,
        planArtifact: { kind: "runner-local", ref: "runner-local://secret-journey/tfplan",
          digest: DIGEST, contentType: "application/vnd.opentofu.plan" },
        providerLockDigest: DIGEST, requiredProviders: [PROVIDER],
        providerInstallation: [{ provider: PROVIDER, mirrored: true,
          installationMethod: "filesystem_mirror", attested: true,
          attestationMethod: "test_filesystem_mirror",
          mirrorPath: `/opt/opentofu/provider-mirror/${PROVIDER}`, installedDigest: `sha256:${"e".repeat(64)}` }],
        summary: { add: 0, change: 0, destroy: 0 }, planResourceChanges: [],
      };
    },
    apply: async (job) => {
      observed.apply = job;
      return { stateDigest: DIGEST, rawOutputRef: job.rawOutputRef, outputs: {},
        providerInstallation: [{ provider: PROVIDER, mirrored: true,
          installationMethod: "filesystem_mirror", attested: true,
          attestationMethod: "test_filesystem_mirror",
          mirrorPath: `/opt/opentofu/provider-mirror/${PROVIDER}`, installedDigest: `sha256:${"e".repeat(64)}` }],
        executionEvidence: fixtureExecutionEvidence(job, "apply") };
    },
  };
  let nextId = 0;
  const controller = new OpenTofuController({
    store, appOwnership: new InMemoryAppOwnershipStore(store), moduleSecretMaterial, runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: () => Date.parse(NOW), newId: (prefix) => `${prefix}_secret_journey_${++nextId}`,
  });
  await expect(controller.createCapsulePlan(CAPSULE, { actor: "user_other", actorOwnershipEpoch: 0 },
    { compatibilityReportId: "caprep_secret_journey" })).rejects.toThrow();
  const planned = await controller.createCapsulePlan(CAPSULE, { actor: OWNER, actorOwnershipEpoch: 0 },
    { compatibilityReportId: "caprep_secret_journey" });
  expect(planned.planRun.status).toBe("succeeded");
  expect(observed.plan?.credentials?.runtimeInputs).toEqual([{
    variableName: MODULE_SECRET_VARIABLE, names: ["INPUT_00"], values: { INPUT_00: VALUE },
  }]);
  expect(observed.plan?.credentials?.env).toEqual({});
  expect(observed.plan?.credentials?.manifest.bindings).toEqual([]);
  expect(observed.plan?.generatedRoot?.files["variables.tf"]).toContain("ephemeral = true");
  expect(observed.plan?.generatedRoot?.files["main.tf"]).toContain("access_passcode =");
  expect(JSON.stringify([observed.plan?.variables, observed.plan?.generatedRoot,
    await store.getPlanRun(planned.planRun.id), await store.getPlanRunInputs(planned.planRun.id)]))
    .not.toContain(VALUE);

  const applied = await controller.createApplyRun({
    planRunId: planned.planRun.id, expected: applyExpectedGuardFromPlanRun(planned.planRun),
  }, { actor: OWNER, actorOwnershipEpoch: 0 });
  expect(applied.applyRun.status).toBe("succeeded");
  expect(observed.apply?.credentials?.runtimeInputs).toEqual([{
    variableName: MODULE_SECRET_VARIABLE, names: ["INPUT_00"], values: { INPUT_00: VALUE },
  }]);
  expect(observed.apply?.credentials?.env).toEqual({});
  expect(JSON.stringify([applied, await store.getApplyRun(applied.applyRun.id)])).not.toContain(VALUE);
  const generation = await moduleSecretMaterial.describe({
    workspaceId: WORKSPACE, capsuleId: CAPSULE, sourceId: SOURCE, modulePath: ".",
    ownerAccountId: OWNER, names: ["access_passcode"],
  });
  await expect(moduleSecretMaterial.open({
    workspaceId: WORKSPACE, capsuleId: CAPSULE, sourceId: SOURCE, modulePath: ".",
    ownerAccountId: "user_other", names: ["access_passcode"],
  }, generation)).rejects.toThrow("module secret material unavailable");

  // A paid execution destination cannot read source files without a separate
  // compatibility lease. Teardown has only the applied Plan and its Snapshot.
  const saved = (await store.getPlanRun(planned.planRun.id))!;
  const contract = saved.protectedModuleInputs!;
  expect(contract.nonce).toBe(generation.nonce);
  expect(contract.profileDigest).toBe(generation.profileDigest);
  expect(contract.declarations).toEqual([{
    name: "access_passcode", type: "string", hasDefault: false,
    sensitive: true, ephemeral: true,
  }]);
  expect(publicPlanRun(saved)).not.toHaveProperty("protectedModuleInputs");
  expect(await store.getPlanRunInputs(saved.id)).toBeUndefined();
  const actor = { actor: OWNER, actorOwnershipEpoch: 0 };
  let reportReads = 0;
  store.getCapsuleCompatibilityReport = async () => {
    ++reportReads;
    throw new Error("A past compatibility report is not teardown authority");
  };
  for (const altered of [
    { ...contract, nonce: "unrelated" },
    { ...contract, profileDigest: "unrelated" },
    { ...contract, declarations: contract.declarations.map((d) => ({ ...d, ephemeral: false })) },
  ]) {
    await store.putPlanRun({ ...saved, protectedModuleInputs: altered });
    await expect(controller.createCapsuleDestroyPlan(CAPSULE, actor))
      .rejects.toMatchObject({ code: "failed_precondition" });
  }
  await store.putPlanRun(saved);
  const destroy = await controller.createCapsuleDestroyPlan(CAPSULE, actor);
  expect(destroy.planRun.status).toBe("waiting_approval");
  expect(destroy.planRun.compatibilityReportId).toBeUndefined();
  expect(destroy.planRun.sourceSnapshotId).toBe(SNAPSHOT);
  expect(reportReads).toBe(0);
  expect(observed.plan?.credentials?.runtimeInputs).toEqual([{
    variableName: MODULE_SECRET_VARIABLE, names: ["INPUT_00"], values: { INPUT_00: VALUE },
  }]);
  const removal = (await store.getPlanRun(destroy.planRun.id))!;
  expect(removal.protectedModuleInputs).toEqual(contract);
  expect(JSON.stringify(removal)).not.toContain(VALUE);
});
