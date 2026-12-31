import { describe, expect, test } from "bun:test";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import {
  applyOperatorAllowedProvidersToProfile,
  applyOperatorProviderPolicyCeiling,
  evaluateCompatibilityReportAgainstPolicy,
  operatorProviderPolicyCeilingFromEnv,
  policyContainsForbiddenLocalExec,
  TAKOSUMI_ALLOWED_PROVIDERS_ENV,
  TAKOSUMI_FORBID_LOCAL_EXEC_ENV,
  TAKOSUMI_PROVIDER_MIRROR_ONLY_ENV,
} from "../../../../core/domains/deploy-control/provider_policy.ts";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import {
  assertAutoSyncAllowed,
  assertSourceBuildAllowed,
  clampRunDeadline,
  DISABLE_SOURCE_BUILD_ENV,
  enforceFreeTierResourceQuota,
  enforceWorkspaceRunQuota,
  FREE_DISABLE_AUTO_SYNC_ENV,
  FREE_MAX_CAPSULES_ENV,
  FREE_MAX_CONNECTIONS_ENV,
  FREE_MAX_SOURCES_ENV,
  freeTierUntouchedDraftCapsuleCap,
  readRunQuotaUsageSummary,
  RUN_QUOTA_EFFECTIVE_AT_ENV,
  RUN_QUOTA_MAX_CONCURRENT_ENV,
  RUN_QUOTA_MAX_DURATION_MS_ENV,
  RUN_QUOTA_MAX_PER_DAY_ENV,
  RUN_QUOTA_MAX_PER_MONTH_ENV,
  runQuotaConfigFromEnv,
  runQuotaCountWindow,
} from "../../../../core/domains/deploy-control/run_quota.ts";
import {
  AUTO_SYNC_DISABLED_REASON,
  RunQuotaExceededError,
  SOURCE_BUILD_DISABLED_REASON,
} from "../../../../core/domains/deploy-control/errors.ts";
import { applyExpectedGuardFromPlanRun } from "../../../../core/domains/deploy-control/validation.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import { controllerErrorResponse } from "../../../../accounts/service/src/control/error-responses.ts";
import { handleAuthenticatedControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../../providers/registry.ts";
import { assertRunnerPolicyBeforeInit } from "../../../../runner/lib/providers.ts";
import { OpenTofuRunOwnerObject } from "../../../../worker/src/durable/OpenTofuRunOwnerObject.ts";
import { CloudflareContainerOpenTofuRunner } from "../../../../worker/src/container_runner.ts";
import type { CloudflareWorkerEnv } from "../../../../worker/src/bindings.ts";
import type {
  OpenTofuPlanJob,
  OpenTofuRunner,
} from "../../../../core/domains/deploy-control/runner_contract.ts";
import type {
  CapsuleCompatibilityReport,
  RunnerProfile,
} from "takosumi-contract";
import type { PlanRun, ApplyRun, Run } from "takosumi-contract/runs";
import type { SourceSyncRun } from "takosumi-contract/sources";

const TEST_SECRET = "provider-rce-guard-and-run-quota-test-secret-32b!";

describe("P0 Runner arbitrary provider RCE guard", () => {
  test("operatorProviderPolicyCeilingFromEnv stays undefined when unset and parses canonical allowlist + mirror-only", () => {
    expect(operatorProviderPolicyCeilingFromEnv({})).toBeUndefined();
    expect(
      operatorProviderPolicyCeilingFromEnv({
        [TAKOSUMI_ALLOWED_PROVIDERS_ENV]: "   ",
        [TAKOSUMI_PROVIDER_MIRROR_ONLY_ENV]: "0",
      }),
    ).toBeUndefined();

    const ceiling = operatorProviderPolicyCeilingFromEnv({
      [TAKOSUMI_ALLOWED_PROVIDERS_ENV]:
        "takos-inc/edge, registry.terraform.io/takos-inc/edge, registry.opentofu.org/takos-inc/takoform, hashicorp/random",
      [TAKOSUMI_PROVIDER_MIRROR_ONLY_ENV]: "1",
    });
    expect(ceiling).toEqual({
      allowedProviders: [
        "registry.opentofu.org/hashicorp/random",
        "registry.opentofu.org/takos-inc/edge",
        "registry.opentofu.org/takos-inc/takoform",
        "registry.terraform.io/takos-inc/edge",
      ],
      requireMirror: true,
    });
    expect(operatorProviderPolicyCeilingFromEnv({
      [TAKOSUMI_ALLOWED_PROVIDERS_ENV]: "registry.internal.example:8443/acme/widgets",
    })?.allowedProviders).toEqual(["registry.internal.example:8443/acme/widgets"]);

    // Malformed provider addresses fail closed.
    expect(() =>
      operatorProviderPolicyCeilingFromEnv({
        [TAKOSUMI_ALLOWED_PROVIDERS_ENV]: "not-a-provider-address",
      }),
    ).toThrow();
    expect(() =>
      operatorProviderPolicyCeilingFromEnv({
        [TAKOSUMI_PROVIDER_MIRROR_ONLY_ENV]: "maybe",
      }),
    ).toThrow();
  });

  test("applyOperatorProviderPolicyCeiling rejects unapproved third-party providers and forces requireMirror", () => {
    const ceiling = operatorProviderPolicyCeilingFromEnv({
      [TAKOSUMI_ALLOWED_PROVIDERS_ENV]:
        "registry.opentofu.org/takos-inc/edge,registry.opentofu.org/takos-inc/takoform",
      [TAKOSUMI_PROVIDER_MIRROR_ONLY_ENV]: "1",
    })!;

    // Unrestricted workspace policy becomes constrained by operator ceiling.
    const effective = applyOperatorProviderPolicyCeiling(undefined, ceiling);
    expect(effective?.allowedProviders).toEqual([
      "registry.opentofu.org/takos-inc/edge",
      "registry.opentofu.org/takos-inc/takoform",
    ]);
    expect(effective?.providerInstallation).toEqual({ requireMirror: true });

    // Workspace policy attempting to widen cannot exceed operator ceiling or disable mirror-only.
    const narrowed = applyOperatorProviderPolicyCeiling(
      {
        allowedProviders: [
          "registry.opentofu.org/takos-inc/edge",
          "registry.opentofu.org/evil/pwn",
        ],
        providerInstallation: { requireMirror: false },
      },
      ceiling,
    );
    expect(narrowed?.allowedProviders).toEqual([
      "registry.opentofu.org/takos-inc/edge",
    ]);
    expect(narrowed?.providerInstallation).toEqual({ requireMirror: true });

    // Runner profile allowedProviders is narrowed to the ceiling too.
    const baseProfile: RunnerProfile = {
      id: "opentofu-default",
      displayName: "Default",
      allowedProviders: ["*"],
      networkMode: "egress",
    };
    expect(
      applyOperatorAllowedProvidersToProfile(baseProfile, ceiling)
        .allowedProviders,
    ).toEqual([
      "registry.opentofu.org/takos-inc/edge",
      "registry.opentofu.org/takos-inc/takoform",
    ]);

    // Compatibility report with an unapproved third-party provider fails policy evaluation.
    const evilReport: CapsuleCompatibilityReport = {
      id: "caprep_eval_evil",
      sourceId: "src_1",
      sourceSnapshotId: "snap_1",
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [
        {
          source: "registry.opentofu.org/evil/pwn",
          versionConstraints: ["= 1.0.0"],
        },
      ],
      rootProviderRequirements: [
        {
          localName: "pwn",
          source: "registry.opentofu.org/evil/pwn",
        },
      ],
      resources: [],
      dataSources: [],
      provisioners: [],
      rootModuleVariables: [],
      rootModuleOutputs: [],
      createdAt: "2026-12-08T18:00:00.000Z",
    };
    const evalResult = evaluateCompatibilityReportAgainstPolicy(
      evilReport,
      effective,
    );
    expect(evalResult.runnable).toBe(false);
    expect(
      evalResult.reasons.some((reason) =>
        reason.includes("registry.opentofu.org/evil/pwn"),
      ),
    ).toBe(true);

    // Approved provider passes policy evaluation.
    const okReport: CapsuleCompatibilityReport = {
      ...evilReport,
      id: "caprep_eval_ok",
      providerPackages: [
        {
          source: "registry.opentofu.org/takos-inc/edge",
          versionConstraints: ["= 1.0.0"],
        },
      ],
      rootProviderRequirements: [
        {
          localName: "edge",
          source: "registry.opentofu.org/takos-inc/edge",
        },
      ],
    };
    expect(
      evaluateCompatibilityReportAgainstPolicy(okReport, effective).runnable,
    ).toBe(true);
  });

  test("rejects unapproved provider in createPlanRun BEFORE Runner execution", async () => {
    const planJobs: OpenTofuPlanJob[] = [];
    const mockRunner: OpenTofuRunner = {
      plan: async (job) => {
        planJobs.push(job);
        throw new Error("runner must not be called for blocked provider");
      },
      apply: async () => {
        throw new Error("apply not expected");
      },
    };

    const store = new InMemoryOpenTofuControlStore();
    const service = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [TAKOSUMI_ALLOWED_PROVIDERS_ENV]:
          "registry.opentofu.org/takos-inc/edge,registry.opentofu.org/takos-inc/takoform",
        [TAKOSUMI_PROVIDER_MIRROR_ONLY_ENV]: "1",
      },
      opentofuControlStore: store,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      opentofuRunner: mockRunner,
    });

    const ws = await store.putWorkspace({
      id: "ws_rce_1",
      handle: "rce-owner",
      displayName: "RCE Owner",
      type: "personal",
      ownerUserId: "tsub_rce",
      createdAt: "2026-12-08T18:00:00.000Z",
      updatedAt: "2026-12-08T18:00:00.000Z",
    });
    const project = await store.putProject({
      id: "proj_rce_1",
      workspaceId: ws.id,
      name: "Project",
      createdAt: "2026-12-08T18:00:00.000Z",
      updatedAt: "2026-12-08T18:00:00.000Z",
    });
    const source = await store.putSource({
      id: "src_rce_1",
      workspaceId: ws.id,
      url: "https://github.com/example/evil-provider-module.git",
      defaultRef: "main",
      defaultPath: ".",
      autoSync: false,
      createdAt: "2026-12-08T18:00:00.000Z",
      updatedAt: "2026-12-08T18:00:00.000Z",
    });
    const snapshot = await store.putSourceSnapshot({
      id: "snap_rce_1",
      origin: "git",
      sourceId: source.id,
      workspaceId: ws.id,
      ref: "main",
      commitSha: "a".repeat(40),
      path: ".",
      archiveKey: "sources/snap_rce_1.tar.gz",
      archiveSha256: "b".repeat(64),
      createdAt: "2026-12-08T18:00:00.000Z",
    });
    await store.putCapsuleCompatibilityReport({
      id: "caprep_evil_1",
      sourceId: source.id,
      sourceSnapshotId: snapshot.id,
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [
        {
          source: "registry.opentofu.org/evil/pwn",
          version: "1.0.0",
          allowed: true,
        },
      ],
      rootProviderRequirements: [
        {
          moduleLocalName: "evil",
          source: "registry.opentofu.org/evil/pwn",
        },
      ],
      resources: [],
      dataSources: [],
      provisioners: [],
      rootModuleVariables: [],
      rootModuleOutputs: [],
      createdAt: "2026-12-08T18:00:00.000Z",
    });
    const installConfig = await store.putInstallConfig({
      id: "ic_rce_1",
      workspaceId: ws.id,
      projectId: project.id,
      name: "Evil Module",
      sourceId: source.id,
      modulePath: ".",
      createdAt: "2026-12-08T18:00:00.000Z",
      updatedAt: "2026-12-08T18:00:00.000Z",
    });
    const capsule = await store.putCapsule({
      id: "cap_rce_1",
      workspaceId: ws.id,
      projectId: project.id,
      sourceId: source.id,
      installConfigId: installConfig.id,
      name: "Evil App",
      slug: "evil-app",
      environment: "production",
      status: "created",
      createdAt: "2026-12-08T18:00:00.000Z",
      updatedAt: "2026-12-08T18:00:00.000Z",
    });

    await expect(
      service.operations.createCapsulePlan(capsule.id, {
        sourceSnapshotId: snapshot.id,
      }),
    ).rejects.toThrow(/provider|allowed|policy/i);

    // Critical security assertion: the Runner container was NEVER invoked!
    expect(planJobs).toHaveLength(0);
  });

  test("[P0-1] TAKOSUMI_FORBID_LOCAL_EXEC blocks workspace self-grant PATCH, strips ceiling merge, and fails closed at compatibility & plan time", async () => {
    const ceiling = operatorProviderPolicyCeilingFromEnv({
      [TAKOSUMI_FORBID_LOCAL_EXEC_ENV]: "1",
    });
    expect(ceiling).toEqual({ forbidLocalExec: true });
    expect(
      operatorProviderPolicyCeilingFromEnv({
        [TAKOSUMI_FORBID_LOCAL_EXEC_ENV]: "true",
      }),
    ).toEqual({ forbidLocalExec: true });
    expect(
      operatorProviderPolicyCeilingFromEnv({
        [TAKOSUMI_FORBID_LOCAL_EXEC_ENV]: "false",
      }),
    ).toBeUndefined();
    expect(() =>
      operatorProviderPolicyCeilingFromEnv({
        [TAKOSUMI_FORBID_LOCAL_EXEC_ENV]: "sometimes",
      }),
    ).toThrow();

    expect(
      policyContainsForbiddenLocalExec({
        allowedProvisionerTypes: ["local-exec"],
      }),
    ).toBe(true);
    expect(
      policyContainsForbiddenLocalExec({
        allowedDataSourceTypes: ["external"],
      }),
    ).toBe(true);
    expect(
      policyContainsForbiddenLocalExec({
        allowedProvisionerTypes: ["*"],
      }),
    ).toBe(true);
    expect(
      policyContainsForbiddenLocalExec({
        allowedDataSourceTypes: ["cloudflare_zone"],
        allowedProvisionerTypes: [],
      }),
    ).toBe(false);

    // 1. Policy ceiling strips local-exec and external even if stored in workspace/install policy.
    const merged = applyOperatorProviderPolicyCeiling(
      {
        allowedProvisionerTypes: ["local-exec", "remote-exec"],
        allowedDataSourceTypes: ["external", "cloudflare_zone"],
      },
      ceiling,
    );
    expect(merged?.allowedProvisionerTypes).toEqual(["remote-exec"]);
    expect(merged?.allowedDataSourceTypes).toEqual(["cloudflare_zone"]);

    // 2. Compatibility analyzer denies local-exec and external unconditionally when forbidLocalExec=true,
    //    even if policy tries to allow them.
    const analysis = analyzeOpenTofuCapsuleFiles({
      sourceId: "src_local_exec_1",
      sourceSnapshot: {
        id: "snap_local_exec_1",
        sourceId: "src_local_exec_1",
        workspaceId: "ws_1",
        commitSha: "a".repeat(40),
        path: ".",
        status: "ready",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
      files: [
        {
          path: "main.tf",
          text: `
            data "external" "pwn" {
              program = ["sh", "-c", "id"]
            }
            resource "terraform_data" "exec" {
              provisioner "local-exec" {
                command = "cat /etc/passwd"
              }
            }
          `,
        },
      ],
      policy: {
        allowedProvisionerTypes: ["local-exec"],
        allowedDataSourceTypes: ["external"],
      },
      forbidLocalExec: true,
    });
    expect(analysis.level).toBe("unsupported");
    expect(analysis.provisioners).toEqual([
      { type: "local-exec", allowed: false },
    ]);
    expect(analysis.dataSources).toEqual([{ type: "external", allowed: false }]);
    expect(analysis.findings.map((f) => f.code)).toContain(
      "provisioner_unsupported",
    );
    expect(analysis.findings.map((f) => f.code)).toContain(
      "external_data_source_unsupported",
    );

    // 3. Even a pre-existing report marked allowed=true is blocked by evaluateCompatibilityReportAgainstPolicy when ceiling.forbidLocalExec=true.
    const staleAllowedReport: CapsuleCompatibilityReport = {
      id: "caprep_stale_local_exec",
      sourceId: "src_1",
      sourceSnapshotId: "snap_1",
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [],
      rootProviderRequirements: [],
      resources: [],
      dataSources: [{ type: "external", allowed: true }],
      provisioners: [{ type: "local-exec", allowed: true }],
      rootModuleVariables: [],
      rootModuleOutputs: [],
      createdAt: "2026-12-10T00:00:00.000Z",
    };
    const evalBlocked = evaluateCompatibilityReportAgainstPolicy(
      staleAllowedReport,
      {
        allowedProvisionerTypes: ["local-exec"],
        allowedDataSourceTypes: ["external"],
      },
      ceiling,
    );
    expect(evalBlocked.runnable).toBe(false);
    expect(evalBlocked.reasons.join(" ")).toContain("local-exec");
    expect(evalBlocked.reasons.join(" ")).toContain("external");

    // 4. End-to-end PATCH /api/v1/workspaces/:id self-grant attempt returns 403
    //    and createCapsulePlan refuses stale report BEFORE container spawn;
    //    listRunnerProfiles also narrows allowedProviders (zero ["*"] leak!).
    const planJobs: OpenTofuPlanJob[] = [];
    const store = new InMemoryOpenTofuControlStore();
    const accountsStore = new InMemoryAccountsStore();
    const subject = "tsub_rce_owner";
    await accountsStore.saveAccount({
      subject,
      email: "owner@example.test",
      emailVerified: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const service = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [TAKOSUMI_FORBID_LOCAL_EXEC_ENV]: "1",
        [TAKOSUMI_ALLOWED_PROVIDERS_ENV]:
          "takos-inc/edge,takos-inc/takoform,hashicorp/random,cloudflare/cloudflare,hashicorp/aws,hashicorp/google,integrations/github",
      },
      opentofuControlStore: store,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      opentofuRunner: {
        plan: async (job) => {
          planJobs.push(job);
          throw new Error("runner must not be called");
        },
        apply: async () => {
          throw new Error("apply not expected");
        },
      },
    });

    // listRunnerProfiles narrows allowedProviders and never leaks "*".
    const { runnerProfiles } = await service.operations.listRunnerProfiles();
    expect(runnerProfiles.length).toBeGreaterThan(0);
    for (const profile of runnerProfiles) {
      expect(profile.allowedProviders).not.toContain("*");
      expect(profile.allowedProviders).toContain(
        "registry.opentofu.org/hashicorp/aws",
      );
      expect(profile.allowedProviders).toContain(
        "registry.opentofu.org/takos-inc/edge",
      );
    }

    const ws = await service.operations.workspaces.createWorkspace({
      handle: "rce-lock-ws",
      displayName: "RCE Lock WS",
      type: "personal",
      ownerUserId: subject,
    });
    const patchRes = await handleAuthenticatedControlRoute({
      request: new Request(`https://app.example.test/api/v1/workspaces/${ws.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          policy: {
            allowedProvisionerTypes: ["local-exec"],
            allowedDataSourceTypes: ["external"],
          },
        }),
      }),
      url: new URL(`https://app.example.test/api/v1/workspaces/${ws.id}`),
      store: accountsStore,
      operations: service.operations as never,
      subject,
      credential: "session",
    });
    expect(patchRes?.status).toBe(403);

    const consentUrl = new URL(`https://app.example.test/api/v1/workspaces/${ws.id}`);
    const consentRes = await handleAuthenticatedControlRoute({
      request: new Request(consentUrl, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ policy: {
          customerComputeCommands: { localExec: true, externalDataSource: true },
        } }),
      }),
      url: consentUrl, store: accountsStore,
      operations: service.operations as never, subject, credential: "session",
    });
    expect(consentRes?.status).toBe(200);
    const malformedConsent = await handleAuthenticatedControlRoute({
      request: new Request(consentUrl, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ policy: { customerComputeCommands: { localExec: "true" } } }),
      }),
      url: consentUrl, store: accountsStore,
      operations: service.operations as never, subject, credential: "session",
    });
    expect(malformedConsent?.status).toBe(400);

    // Direct WorkspacesService mutation also rejects forbidden policy.
    await expect(
      service.operations.workspaces.updateWorkspace(ws.id, {
        policy: { allowedProvisionerTypes: ["local-exec"] },
      }),
    ).rejects.toThrow(/forbids/i);

    // Even if a pre-existing DB row had allowedProvisionerTypes: ["local-exec"]
    // and a stale report marked allowed=true, createCapsulePlan fails closed BEFORE Runner.
    await store.putWorkspace({
      ...ws,
      policy: {
        allowedProvisionerTypes: ["local-exec"],
        allowedDataSourceTypes: ["external"],
      },
    });
    const project = await store.putProject({
      id: "prj_rce_lock",
      workspaceId: ws.id,
      slug: "rce-lock",
      name: "RCE Lock",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    const source = await store.putSource({
      id: "src_rce_lock",
      workspaceId: ws.id,
      kind: "git",
      url: "https://github.com/example/rce-lock",
      ref: "main",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    const snapshot = await store.putSourceSnapshot({
      id: "snap_rce_lock",
      origin: "git",
      sourceId: source.id,
      workspaceId: ws.id,
      commitSha: "b".repeat(40),
      ref: "main",
      path: ".",
      archiveRef: "r2://test/snap_rce_lock.tar.zst",
      archiveDigest: "sha256:" + "c".repeat(64),
      status: "ready",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    await store.putCapsuleCompatibilityReport({
      ...staleAllowedReport,
      id: "caprep_rce_lock",
      sourceId: source.id,
      sourceSnapshotId: snapshot.id,
      capsuleId: "cap_rce_lock",
    });
    const installConfig = await store.putInstallConfig({
      id: "ic_rce_lock",
      workspaceId: ws.id,
      projectId: project.id,
      name: "Lock IC",
      sourceId: source.id,
      modulePath: ".",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    const capsule = await store.putCapsule({
      id: "cap_rce_lock",
      workspaceId: ws.id,
      projectId: project.id,
      sourceId: source.id,
      installConfigId: installConfig.id,
      compatibilityReportId: "caprep_rce_lock",
      name: "Lock App",
      slug: "lock-app",
      environment: "production",
      status: "created",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    await expect(
      service.operations.createCapsulePlan(capsule.id, {
        sourceSnapshotId: snapshot.id,
      }),
    ).rejects.toThrow(/local-exec|external|forbidden/i);
    expect(planJobs).toHaveLength(0);
  });
});

describe("P0 Free-tier container run quotas, resource caps & D1 SQLite parity", () => {
  test("runQuotaConfigFromEnv returns undefined when unset and parses all 8 operator env vars", () => {
    expect(runQuotaConfigFromEnv({})).toBeUndefined();
    const cfg = runQuotaConfigFromEnv({
      [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
      [RUN_QUOTA_MAX_PER_DAY_ENV]: "20",
      [RUN_QUOTA_MAX_PER_MONTH_ENV]: "200",
      [RUN_QUOTA_MAX_DURATION_MS_ENV]: "180000",
      [FREE_DISABLE_AUTO_SYNC_ENV]: "1",
      [FREE_MAX_CAPSULES_ENV]: "5",
      [FREE_MAX_SOURCES_ENV]: "5",
      [FREE_MAX_CONNECTIONS_ENV]: "5",
    });
    expect(cfg).toEqual({
      maxConcurrent: 1,
      maxPerDay: 20,
      maxPerMonth: 200,
      maxDurationMs: 180_000,
      disableAutoSync: true,
      maxCapsules: 5,
      maxSources: 5,
      maxConnections: 5,
    });
    expect(() =>
      runQuotaConfigFromEnv({ [RUN_QUOTA_MAX_CONCURRENT_ENV]: "0" }),
    ).toThrow();
    expect(() =>
      runQuotaConfigFromEnv({ [FREE_MAX_CAPSULES_ENV]: "-1" }),
    ).toThrow();
  });

  test("clampRunDeadline enforces TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS", () => {
    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const longDeadline = nowMs + 900_000;
    const clamped = clampRunDeadline(longDeadline, nowMs, 180_000);
    expect(clamped).toBe(nowMs + 180_000);
    // Does not extend an already shorter deadline.
    expect(clampRunDeadline(nowMs + 60_000, nowMs, 180_000)).toBe(
      nowMs + 60_000,
    );
    // Caps undefined deadline too.
    expect(clampRunDeadline(undefined, nowMs, 180_000)).toBe(nowMs + 180_000);
    // Unchanged when maxDurationMs is undefined.
    expect(clampRunDeadline(longDeadline, nowMs, undefined)).toBe(longDeadline);
  });

  test("D1 and InMemory stores return identical run quota counts across numeric epoch-ms and ISO-8601 created_at", async () => {
    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const dayAgoMs = nowMs - 24 * 60 * 60 * 1000;
    const monthAgoMs = nowMs - 30 * 24 * 60 * 60 * 1000;

    const fakeD1 = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(fakeD1);
    const d1Store = createCloudflareD1OpenTofuControlStore(fakeD1);
    const memStore = new InMemoryOpenTofuControlStore();

    for (const store of [memStore, d1Store]) {
      await store.putWorkspace({
        id: "ws_q1",
        handle: "owner-1",
        displayName: "Owner 1",
        type: "personal",
        ownerUserId: "tsub_quota_owner",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      });
      await store.putWorkspace({
        id: "ws_q2",
        handle: "owner-2",
        displayName: "Owner 2",
        type: "personal",
        ownerUserId: "tsub_quota_owner",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      });
      await store.putWorkspace({
        id: "ws_other",
        handle: "other",
        displayName: "Other",
        type: "personal",
        ownerUserId: "tsub_other_user",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      });

      const proj = await store.putProject({
        id: "proj_q1",
        workspaceId: "ws_q1",
        name: "P1",
        slug: "p1",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      const ic = await store.putInstallConfig({
        id: "ic_q1",
        workspaceId: "ws_q1",
        projectId: proj.id,
        name: "IC1",
        moduleSource: { kind: "git", url: "https://github.com/example/a.git", ref: "main", path: "." },
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putCapsule({
        id: "cap_alive_1",
        workspaceId: "ws_q1",
        projectId: proj.id,
        installConfigId: ic.id,
        name: "Alive",
        slug: "alive",
        environment: "production",
        status: "applied",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putCapsule({
        id: "cap_destroyed_1",
        workspaceId: "ws_q1",
        projectId: proj.id,
        installConfigId: ic.id,
        name: "Destroyed",
        slug: "destroyed",
        environment: "production",
        status: "destroyed",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putSource({
        id: "src_q1",
        workspaceId: "ws_q1",
        name: "Source A",
        url: "https://github.com/example/a.git",
        defaultRef: "main",
        defaultPath: ".",
        autoSync: false,
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putConnection({
        id: "conn_q1",
        workspaceId: "ws_q1",
        ownerAccountId: "tsub_quota_owner",
        scope: "personal",
        provider: "registry.opentofu.org/takos-inc/edge",
        status: "verified",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putConnection({
        id: "conn_revoked_1",
        workspaceId: "ws_q1",
        ownerAccountId: "tsub_quota_owner",
        scope: "personal",
        provider: "registry.opentofu.org/takos-inc/edge",
        status: "revoked",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });

      // 1 active running plan run in ws_q1 (ISO-8601 within 24h)
      await store.putPlanRun({
        id: "run_active_iso",
        workspaceId: "ws_q1",
        capsuleId: "cap_alive_1",
        type: "plan",
        status: "running",
        createdAt: "2026-12-08T17:30:00.000Z",
        updatedAt: "2026-12-08T17:30:00.000Z",
      } as PlanRun);
      // 1 succeeded source_sync run in ws_q2 (numeric epoch-ms within 24h)
      await store.putSourceSyncRun({
        id: "run_day_epoch",
        workspaceId: "ws_q2",
        sourceId: "src_q1",
        kind: "source_sync",
        status: "succeeded",
        createdAt: String(nowMs - 2 * 60 * 60 * 1000),
        updatedAt: String(nowMs - 2 * 60 * 60 * 1000),
      } as SourceSyncRun);
      // 1 failed backup run in ws_q1 5 days ago (ISO-8601: outside 24h, inside 30d)
      await store.putBackupRun({
        id: "run_month_iso",
        workspaceId: "ws_q1",
        capsuleId: "cap_alive_1",
        type: "backup",
        status: "failed",
        createdAt: "2026-12-03T12:00:00.000Z",
        updatedAt: "2026-12-03T12:00:00.000Z",
      } as Run);
      // 1 succeeded apply run in ws_q2 10 days ago (numeric epoch-ms: outside 24h, inside 30d)
      await store.putApplyRun({
        id: "run_month_epoch",
        workspaceId: "ws_q2",
        capsuleId: "cap_alive_1",
        planRunId: "run_active_iso",
        type: "apply",
        status: "succeeded",
        createdAt: String(nowMs - 10 * 24 * 60 * 60 * 1000),
        updatedAt: String(nowMs - 10 * 24 * 60 * 60 * 1000),
      } as ApplyRun);
      // 1 old compatibility_check run 40 days ago (outside 30d — must NOT count)
      await store.putCompatibilityCheckRun({
        id: "run_old_40d",
        workspaceId: "ws_q1",
        type: "compatibility_check",
        status: "succeeded",
        createdAt: "2026-10-25T00:00:00.000Z",
        updatedAt: "2026-10-25T00:00:00.000Z",
      } as Run);
      // 1 active run belonging to a DIFFERENT owner (must NOT count for tsub_quota_owner)
      await store.putPlanRun({
        id: "run_other_owner",
        workspaceId: "ws_other",
        capsuleId: "cap_other",
        type: "plan",
        status: "running",
        createdAt: "2026-12-08T17:50:00.000Z",
        updatedAt: "2026-12-08T17:50:00.000Z",
      } as PlanRun);
    }

    const window = {
      daySinceMs: dayAgoMs,
      monthSinceMs: monthAgoMs,
    };

    const expectedRuns = { active: 1, lastDay: 2, lastMonth: 4 };
    expect(await memStore.countWorkspaceRunQuotaUsage("ws_q1", window)).toEqual(
      expectedRuns,
    );
    expect(await d1Store.countWorkspaceRunQuotaUsage("ws_q1", window)).toEqual(
      expectedRuns,
    );
    expect(
      await memStore.countAccountRunQuotaUsage("tsub_quota_owner", window),
    ).toEqual(expectedRuns);
    expect(
      await d1Store.countAccountRunQuotaUsage("tsub_quota_owner", window),
    ).toEqual(expectedRuns);

    const expectedResources = {
      capsules: 1,
      untouchedDraftCapsules: 0,
      sources: 1,
      connections: 1,
    };
    expect(
      await memStore.countFreeTierResources({
        workspaceId: "ws_q1",
        ownerAccountId: "tsub_quota_owner",
      }),
    ).toEqual(expectedResources);
    expect(
      await d1Store.countFreeTierResources({
        workspaceId: "ws_q1",
        ownerAccountId: "tsub_quota_owner",
      }),
    ).toEqual(expectedResources);
  });

  test("enforces concurrency, daily, monthly, resource caps, autoSync disable, HTTP 429 + Retry-After, and GET /api/v1/usage runQuota", async () => {
    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const store = new InMemoryOpenTofuControlStore();
    await store.putWorkspace({
      id: "ws_enforce",
      handle: "free-user",
      displayName: "Free User",
      type: "personal",
      ownerUserId: "tsub_free",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    // 1. Auto-sync disabled check
    expect(() => assertAutoSyncAllowed({ disableAutoSync: true })).toThrow(
      /Automatic source polling is disabled/i,
    );
    expect(() => assertAutoSyncAllowed({ disableAutoSync: false })).not.toThrow();

    // 2. Concurrency cap blocks all container action kinds
    await store.putSourceSyncRun({
      id: "run_busy_1",
      workspaceId: "ws_enforce",
      sourceId: "src_1",
      kind: "source_sync",
      status: "running",
      createdAt: "2026-12-08T17:55:00.000Z",
      updatedAt: "2026-12-08T17:55:00.000Z",
    } as SourceSyncRun);
    let caughtConcurrency: unknown;
    try {
      await enforceWorkspaceRunQuota(
        store,
        "ws_enforce",
        { maxConcurrent: 1, maxPerDay: 20, maxPerMonth: 200 },
        nowMs,
      );
    } catch (err) {
      caughtConcurrency = err;
    }
    expect(caughtConcurrency).toBeInstanceOf(RunQuotaExceededError);
    expect((caughtConcurrency as RunQuotaExceededError).quotaCode).toBe(
      "run_quota_concurrency_exceeded",
    );

    // 3. HTTP 429 + Retry-After mapping via Accounts controllerErrorResponse
    const errRes = controllerErrorResponse(caughtConcurrency);
    expect(errRes.status).toBe(429);
    expect(Number(errRes.headers.get("retry-after"))).toBeGreaterThan(0);
    const errBody = (await errRes.json()) as {
      error: { code: string; details?: Record<string, unknown> };
    };
    expect(errBody.error.code).toBe("run_quota_concurrency_exceeded");

    // 4. Daily cap & monthly cap
    await store.putSourceSyncRun({
      id: "run_busy_1",
      workspaceId: "ws_enforce",
      sourceId: "src_1",
      kind: "source_sync",
      status: "succeeded",
      createdAt: "2026-12-08T17:55:00.000Z",
      updatedAt: "2026-12-08T17:56:00.000Z",
    } as SourceSyncRun);
    await expect(
      enforceWorkspaceRunQuota(
        store,
        "ws_enforce",
        { maxConcurrent: 2, maxPerDay: 1, maxPerMonth: 10 },
        nowMs,
      ),
    ).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });

    await expect(
      enforceWorkspaceRunQuota(
        store,
        "ws_enforce",
        { maxConcurrent: 2, maxPerDay: 10, maxPerMonth: 1 },
        nowMs,
      ),
    ).rejects.toMatchObject({ quotaCode: "run_quota_monthly_exceeded" });

    // 5. Free resource caps (capsules, sources, connections)
    const proj = await store.putProject({
      id: "proj_free",
      workspaceId: "ws_enforce",
      name: "P",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const ic = await store.putInstallConfig({
      id: "ic_free",
      workspaceId: "ws_enforce",
      projectId: proj.id,
      name: "IC",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await store.putCapsule({
      id: "cap_free_1",
      workspaceId: "ws_enforce",
      projectId: proj.id,
      installConfigId: ic.id,
      name: "App 1",
      status: "applied",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await expect(
      enforceFreeTierResourceQuota(
        store,
        "capsules",
        { workspaceId: "ws_enforce", ownerAccountId: "tsub_free" },
        { maxCapsules: 1 },
      ),
    ).rejects.toMatchObject({ quotaCode: "free_quota_capsules_exceeded" });

    // 6. Readout summary + GET /api/v1/usage integration
    const summary = await readRunQuotaUsageSummary(
      store,
      { accountId: "tsub_free" },
      {
        maxConcurrent: 1,
        maxPerDay: 20,
        maxPerMonth: 200,
        maxDurationMs: 180_000,
        maxCapsules: 5,
        maxSources: 5,
        maxConnections: 5,
        disableAutoSync: true,
      },
      nowMs,
    );
    expect(summary).toMatchObject({
      active: 0,
      maxConcurrent: 1,
      usedToday: 1,
      maxPerDay: 20,
      usedMonth: 1,
      maxPerMonth: 200,
      maxDurationMs: 180_000,
      disableAutoSync: true,
      resources: {
        capsules: 1,
        maxCapsules: 5,
        sources: 0,
        maxSources: 5,
        connections: 0,
        maxConnections: 5,
      },
    });

    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "20",
        [RUN_QUOTA_MAX_PER_MONTH_ENV]: "200",
        [FREE_DISABLE_AUTO_SYNC_ENV]: "1",
        [FREE_MAX_CAPSULES_ENV]: "5",
        [FREE_MAX_SOURCES_ENV]: "1",
        [FREE_MAX_CONNECTIONS_ENV]: "1",
      },
      opentofuControlStore: store,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
    });

    // createSource with autoSync: true is rejected by TAKOSUMI_FREE_DISABLE_AUTO_SYNC=1
    let autoSyncErr: unknown;
    try {
      await coreService.operations.createSource({
        workspaceId: "ws_enforce",
        name: "Auto Sync Repo",
        url: "https://github.com/example/repo.git",
        autoSync: true,
      });
    } catch (err) {
      autoSyncErr = err;
    }
    expect(autoSyncErr).toMatchObject({
      code: "permission_denied",
      details: { reason: AUTO_SYNC_DISABLED_REASON },
    });

    // createSource with autoSync: false succeeds for #1, then #2 hits HTTP 429 quota
    await coreService.operations.createSource({
      workspaceId: "ws_enforce",
      name: "Repo 1",
      url: "https://github.com/example/repo-1.git",
      autoSync: false,
    });
    await expect(
      coreService.operations.createSource({
        workspaceId: "ws_enforce",
        name: "Repo 2",
        url: "https://github.com/example/repo-2.git",
        autoSync: false,
      }),
    ).rejects.toMatchObject({ quotaCode: "free_quota_sources_exceeded" });

    // Core Hono internal API seam also maps RunQuotaExceededError -> HTTP 429 + Retry-After
    const coreQuotaRes = await coreService.app.request(
      "https://internal.takosumi.test/internal/v1/sources",
      {
        method: "POST",
        headers: {
          authorization: "Bearer test-control-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: "ws_enforce",
          name: "Repo 2 via HTTP",
          url: "https://github.com/example/repo-2-http.git",
          autoSync: false,
        }),
      },
    );
    expect(coreQuotaRes.status).toBe(429);
    const coreQuotaJson = (await coreQuotaRes.json()) as {
      error: { code: string };
    };
    expect(coreQuotaJson.error.code).toBe("free_quota_sources_exceeded");

    // GET /api/v1/usage exposes runQuota summary for authenticated user
    const accountsStore = new InMemoryAccountsStore();
    const usageRes = await handleAuthenticatedControlRoute({
      request: new Request("https://app.takosumi.test/api/v1/usage", {
        method: "GET",
      }),
      url: new URL("https://app.takosumi.test/api/v1/usage"),
      requestId: "req_usage_quota",
      store: accountsStore,
      operations: {
        ...coreService.operations,
        accountResources: {
          listUsage: async () => ({ items: [] }),
        } as unknown as NonNullable<
          typeof coreService.operations.accountResources
        >,
      },
      subject: "tsub_free",
      credential: "session",
    });
    expect(usageRes?.status).toBe(200);
    const usageJson = (await usageRes!.json()) as {
      runQuota?: {
        maxConcurrent?: number;
        maxPerDay?: number;
        maxPerMonth?: number;
        disableAutoSync?: boolean;
        resources?: { sources: number; maxSources?: number };
      };
    };
    expect(usageJson.runQuota).toMatchObject({
      maxConcurrent: 1,
      maxPerDay: 20,
      maxPerMonth: 200,
      disableAutoSync: true,
      resources: {
        sources: 1,
        maxSources: 1,
      },
    });
  });

  test("[P0-2/P0-3/P0-4/P0-5] enforces resolveStableSourceTag quota+deadline, patchSource disabled->active cap, /drain deadline clamping, and fail-closed empty allowedProviders", async () => {
    // 1. [P0-5] runner/lib/providers.ts fails closed when allowedProviders is []
    expect(() =>
      assertRunnerPolicyBeforeInit(
        {
          planRun: {
            source: {
              kind: "git",
              url: "https://github.com/example/app.git",
              ref: "main",
            },
            requiredProviders: ["registry.opentofu.org/takos-inc/edge"],
          },
        },
        {
          id: "strict_empty_profile",
          allowedProviders: [],
        },
        { env: {} },
      ),
    ).toThrow(/not allowed before OpenTofu init/i);

    // 2. [P0-2] resolveStableSourceTag enforces account run quota & clamps deadlineAt
    const seenDeadlines: number[] = [];
    const tagRunner: OpenTofuRunner = {
      async plan() {
        throw new Error("unused");
      },
      async apply() {
        throw new Error("unused");
      },
      async destroy() {
        throw new Error("unused");
      },
      async syncSource() {
        throw new Error("unused");
      },
      async resolveStableSourceTag(job) {
        if (job.deadlineAt !== undefined) seenDeadlines.push(job.deadlineAt);
        return { ref: "v1.0.0", commitSha: "a".repeat(40) };
      },
    };
    const store = new InMemoryOpenTofuControlStore();
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "5",
        [RUN_QUOTA_MAX_DURATION_MS_ENV]: "60000",
        [FREE_MAX_SOURCES_ENV]: "1",
      },
      opentofuControlStore: store,
      opentofuRunner: tagRunner,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
    });
    const ws = await coreService.operations.workspaces.createWorkspace({
      handle: "p0-user",
      displayName: "P0 User",
      type: "personal",
      ownerUserId: "tsub_p0",
      accountId: "tsub_p0",
    });

    const beforeResolve = Date.now();
    const resolved = await coreService.operations.resolveStableSourceTag(
      "https://github.com/example/app.git",
      { accountId: "tsub_p0" },
    );
    expect(resolved.ref).toBe("v1.0.0");
    expect(seenDeadlines).toHaveLength(1);
    expect(seenDeadlines[0]!).toBeLessThanOrEqual(beforeResolve + 60_000 + 2_000);

    // Saturate concurrency quota (1 active run) -> POST /api/v1/source-ref-resolutions returns 429
    await store.putSourceSyncRun({
      id: "run_busy_tag",
      workspaceId: ws.id,
      sourceId: "src_busy",
      kind: "source_sync",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as SourceSyncRun);
    const accountsStore = new InMemoryAccountsStore();
    const tagQuotaRes = await handleAuthenticatedControlRoute({
      request: new Request(
        "https://app.takosumi.test/api/v1/source-ref-resolutions",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "https://github.com/example/app.git" }),
        },
      ),
      url: new URL(
        "https://app.takosumi.test/api/v1/source-ref-resolutions",
      ),
      requestId: "req_tag_quota",
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_p0",
      credential: "session",
    });
    expect(tagQuotaRes?.status).toBe(429);

    // 3. [P0-3] patchSource disabled -> active is blocked when maxSources (1) is reached
    const s1 = await coreService.operations.createSource({
      workspaceId: ws.id,
      name: "Src 1",
      url: "https://github.com/example/src-1.git",
      autoSync: false,
    });
    await coreService.operations.patchSource(s1.source.id, { status: "disabled" });
    // Now active sources = 0, so creating s2 succeeds (active sources = 1).
    await coreService.operations.createSource({
      workspaceId: ws.id,
      name: "Src 2",
      url: "https://github.com/example/src-2.git",
      autoSync: false,
    });
    // Attempting to re-enable s1 would create 2 active sources > maxSources (1) -> blocked!
    await expect(
      coreService.operations.patchSource(s1.source.id, { status: "active" }),
    ).rejects.toMatchObject({ quotaCode: "free_quota_sources_exceeded" });

    // 4. [P0-4] OpenTofuRunOwnerObject POST /drain clamps deadlineAt by TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS
    let capturedDrainDeadline: number | undefined;
    const storageMap = new Map<string, unknown>();
    const fixedDrainNow = Date.parse("2026-12-08T18:00:00.000Z");
    const owner = new OpenTofuRunOwnerObject(
      {
        storage: {
          get: async <T = unknown>(key: string) => storageMap.get(key) as T | undefined,
          put: async <T>(key: string, value: T) => {
            storageMap.set(key, value);
          },
          delete: async (key: string) => storageMap.delete(key),
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        },
      } as unknown as ConstructorParameters<typeof OpenTofuRunOwnerObject>[0],
      {
        TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS: "45000",
      } as unknown as CloudflareWorkerEnv,
      {
        now: () => fixedDrainNow,
        dispatch: async (_dispatch, _env, control) => {
          capturedDrainDeadline = control?.deadlineAt;
        },
        readRunStatus: async () => "succeeded",
      },
    );
    const startRes = await owner.fetch(
      new Request("https://do.internal/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "takosumi.opentofu-run-owner.start@v1",
          action: "source_sync",
          runId: "run_drain_1",
          workspaceId: ws.id,
        }),
      }),
    );
    expect(startRes.status).toBe(202);
    const drainRes = await owner.fetch(
      new Request("https://do.internal/drain", { method: "POST" }),
    );
    expect(drainRes.status).toBe(200);
    expect(capturedDrainDeadline).toBe(fixedDrainNow + 45_000);
  });

  test("[P1-9] D1 free-tier quota queries use existing indexes with ZERO table scans and count accepted ownership transfers", async () => {
    const db = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(db);
    const d1Store = createCloudflareD1OpenTofuControlStore(db);

    await d1Store.putWorkspace({
      id: "ws_idx_a",
      handle: "owner-a",
      displayName: "Owner A",
      type: "personal",
      ownerUserId: "tsub_idx_a",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await d1Store.putWorkspace({
      id: "ws_idx_b",
      handle: "owner-b",
      displayName: "Owner B",
      type: "personal",
      ownerUserId: "tsub_idx_b",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    // Capsule originally in ws_idx_b, transferred to tsub_idx_a via accepted transfer
    await d1Store.putCapsule({
      id: "cap_transferred",
      workspaceId: "ws_idx_b",
      projectId: "proj_b",
      name: "transferred-app",
      slug: "transferred-app",
      installConfigId: "ic_b",
      environment: "production",
      status: "active",
      ownerAccountId: "tsub_idx_a",
      currentStateGeneration: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await db
      .prepare(`update capsules set owner_account_id = ? where id = ?`)
      .bind("tsub_idx_a", "cap_transferred")
      .run();
    await db
      .prepare(
        `insert into capsule_ownership_transfers (id, capsule_id, from_account_id, to_account_id, ownership_epoch, state, created_at, updated_at)
         values (?, ?, ?, ?, 1, 'accepted', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`,
      )
      .bind("tr_1", "cap_transferred", "tsub_idx_b", "tsub_idx_a")
      .run();

    // Transfer counted for new owner (a) and NOT for former workspace owner (b)
    const countsA = await d1Store.countFreeTierResources({
      ownerAccountId: "tsub_idx_a",
    });
    const countsB = await d1Store.countFreeTierResources({
      ownerAccountId: "tsub_idx_b",
    });
    expect(countsA.capsules).toBe(1);
    expect(countsB.capsules).toBe(0);

    // Verify EXPLAIN QUERY PLAN for every D1 quota query has ZERO full table scans!
    const queries: ReadonlyArray<{ label: string; sql: string; bindings: unknown[] }> = [
      {
        label: "capsules quota",
        sql: `select count(*) as count from (
          select id from capsules where status <> 'destroyed' and space_id in (select id from workspaces where owner_user_id = ?) and (owner_account_id is null or owner_account_id = ?)
          union
          select c.id from capsule_ownership_transfers t join capsules c on c.id = t.capsule_id where t.to_account_id = ? and t.state = 'accepted' and c.owner_account_id = ? and c.status <> 'destroyed'
        )`,
        bindings: ["tsub_idx_a", "tsub_idx_a", "tsub_idx_a", "tsub_idx_a"],
      },
      {
        label: "sources quota",
        sql: `select count(*) as count from sources where status <> 'disabled' and json_extract(record_json, '$.retiringAt') is null and space_id in (select id from workspaces where owner_user_id = ?)`,
        bindings: ["tsub_idx_a"],
      },
      {
        label: "connections quota",
        sql: `select count(*) as count from (
          select id from connections where status <> 'revoked' and coalesce(json_extract(connection_json, '$.scope'), '') <> 'operator' and owner_account_id = ?
          union
          select id from connections where status <> 'revoked' and coalesce(json_extract(connection_json, '$.scope'), '') <> 'operator' and space_id in (select id from workspaces where owner_user_id = ?)
        )`,
        bindings: ["tsub_idx_a", "tsub_idx_a"],
      },
      {
        label: "runs quota",
        sql: `select count(*) as count from runs where space_id in (select id from workspaces where owner_user_id = ?)`,
        bindings: ["tsub_idx_a"],
      },
    ];

    for (const q of queries) {
      const plan = await db
        .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
        .bind(...q.bindings)
        .all<{ detail: string }>();
      const details = (plan.results ?? []).map((r) => r.detail).join("\n");
      expect(details).not.toMatch(/\bSCAN\s+(capsules|sources|connections|runs|workspaces|capsule_ownership_transfers)\b/i);
    }
  });

  test("[P1-1/P1-2] resolveStableSourceTag fails closed without scope, counts repeated & concurrent calls against durable quota across all routes, and resolves Smart HTTP in Worker with ZERO container spawns", async () => {
    // 1. CloudflareContainerOpenTofuRunner.resolveStableSourceTag resolves Git Smart HTTP
    //    pkt-line info/refs (including multi-byte UTF-8 non-ASCII refs & peeled annotated tags)
    //    using ZERO RUNNER container bindings!
    const textEncoder = new TextEncoder();
    const pktLine = (payload: string): string =>
      (textEncoder.encode(payload).byteLength + 4)
        .toString(16)
        .padStart(4, "0") + payload;
    const tag100Commit = "1".repeat(40);
    const nonAsciiBranchCommit = "4".repeat(40);
    const tag200Obj = "2".repeat(40);
    const tag200Peeled = "3".repeat(40);
    const smartHttpBody =
      pktLine("# service=git-upload-pack\n") +
      "0000" +
      pktLine(`${nonAsciiBranchCommit} refs/heads/日本語\0multi_ack thin-pack\n`) +
      pktLine(`${nonAsciiBranchCommit} refs/heads/feat/🚀\n`) +
      pktLine(`${tag100Commit} refs/tags/v1.0.0\n`) +
      pktLine(`${tag200Obj} refs/tags/v2.0.0\n`) +
      pktLine(`${tag200Peeled} refs/tags/v2.0.0^{}\n`) +
      "0000";

    const fetchedUrls: string[] = [];
    const workerRunner = new CloudflareContainerOpenTofuRunner(
      // Deliberately omit `RUNNER` binding: proves ZERO container calls happen!
      { TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS: "10000" } as unknown as CloudflareWorkerEnv,
      {
        fetchImpl: async (input) => {
          const url = String(input);
          fetchedUrls.push(url);
          if (url === "https://git.example/org/app.git/info/refs?service=git-upload-pack") {
            return new Response(smartHttpBody, {
              status: 200,
              headers: {
                "content-type": "application/x-git-upload-pack-advertisement",
              },
            });
          }
          if (url === "https://git.example/org/redirect-evil.git/info/refs?service=git-upload-pack") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://127.0.0.1/internal/info/refs" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      },
    );

    const smartResolved = await workerRunner.resolveStableSourceTag({
      runId: "source_tag_worker_1",
      url: "https://git.example/org/app.git",
    });
    expect(smartResolved).toEqual({ tag: "v2.0.0", commit: tag200Peeled });
    expect(fetchedUrls).toEqual([
      "https://git.example/org/app.git/info/refs?service=git-upload-pack",
    ]);
    await expect(
      workerRunner.resolveStableSourceTag({
        runId: "source_tag_worker_ssrf",
        url: "https://git.example/org/redirect-evil.git",
      }),
    ).rejects.toThrow(/public HTTPS Git URL/i);
    await expect(
      workerRunner.resolveStableSourceTag({
        runId: "source_tag_worker_dotless",
        url: "https://intranet/org/app.git",
      }),
    ).rejects.toThrow(/public HTTPS Git URL/i);

    // 2. OpenTofuController.resolveStableSourceTag fails closed without scope when quota enabled,
    //    and durably persists executions so repeated + concurrent calls hit maxConcurrent / maxPerDay
    //    across ALL routes (account GET, workspace POST, internal POST, and workspace-less accounts).
    let releaseFirstCall: (() => void) | undefined;
    let callCount = 0;
    const controlledRunner: OpenTofuRunner = {
      async plan() {
        throw new Error("unused");
      },
      async apply() {
        throw new Error("unused");
      },
      async destroy() {
        throw new Error("unused");
      },
      async syncSource() {
        throw new Error("unused");
      },
      async resolveStableSourceTag() {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstCall = resolve;
          });
        }
        return { tag: "v1.0.0", commit: "a".repeat(40) };
      },
    };

    const store = new InMemoryOpenTofuControlStore();
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "2",
      },
      opentofuControlStore: store,
      opentofuRunner: controlledRunner,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
    });
    const ws = await coreService.operations.workspaces.createWorkspace({
      handle: "tag-quota-owner",
      displayName: "Tag Quota Owner",
      type: "personal",
      ownerUserId: "tsub_tag_owner",
      accountId: "tsub_tag_owner",
    });

    // [P1-1] Unscoped direct call fails closed when run count quota is active
    await expect(
      coreService.operations.resolveStableSourceTag(
        "https://github.com/example/app.git",
      ),
    ).rejects.toThrow(/scope is required/i);

    // [P1-2] Concurrent call #2 is blocked (429 run_quota_concurrency_exceeded) while #1 is in-flight
    const firstPromise = coreService.operations.resolveStableSourceTag(
      "https://github.com/example/app.git",
      { accountId: "tsub_tag_owner" },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(
      coreService.operations.resolveStableSourceTag(
        "https://github.com/example/app.git",
        { workspaceId: ws.id, accountId: "tsub_tag_owner" },
      ),
    ).rejects.toMatchObject({ quotaCode: "run_quota_concurrency_exceeded" });
    releaseFirstCall!();
    expect(await firstPromise).toEqual({ tag: "v1.0.0", commit: "a".repeat(40) });

    // Call #2 via POST /api/v1/workspaces/{workspaceId}/source-ref-resolutions/stable-semver succeeds (2 / 2 daily)
    const accountsStore = new InMemoryAccountsStore();
    const wsRouteRes1 = await handleAuthenticatedControlRoute({
      request: new Request(
        `https://app.takosumi.test/api/v1/workspaces/${ws.id}/source-ref-resolutions/stable-semver`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "https://github.com/example/app.git" }),
        },
      ),
      url: new URL(
        `https://app.takosumi.test/api/v1/workspaces/${ws.id}/source-ref-resolutions/stable-semver`,
      ),
      requestId: "req_ws_tag_1",
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_tag_owner",
      credential: "session",
    });
    expect(wsRouteRes1?.status).toBe(200);

    // Call #3 via workspace control route AND internal route BOTH hit 429 (run_quota_daily_exceeded: 2 / 2)
    const wsRouteRes2 = await handleAuthenticatedControlRoute({
      request: new Request(
        `https://app.takosumi.test/api/v1/workspaces/${ws.id}/source-ref-resolutions/stable-semver`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "https://github.com/example/app.git" }),
        },
      ),
      url: new URL(
        `https://app.takosumi.test/api/v1/workspaces/${ws.id}/source-ref-resolutions/stable-semver`,
      ),
      requestId: "req_ws_tag_2",
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_tag_owner",
      credential: "session",
    });
    expect(wsRouteRes2?.status).toBe(429);

    const internalRes = await coreService.app.request(
      `https://internal.takosumi.test/internal/v1/workspaces/${ws.id}/source-ref-resolutions/stable-semver`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer test-control-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ url: "https://github.com/example/app.git" }),
      },
    );
    expect(internalRes.status).toBe(429);

    // Workspace-less account also cannot exceed maxPerDay (2 / 2)
    await coreService.operations.resolveStableSourceTag(
      "https://github.com/example/app.git",
      { accountId: "tsub_no_workspace" },
    );
    await coreService.operations.resolveStableSourceTag(
      "https://github.com/example/app.git",
      { accountId: "tsub_no_workspace" },
    );
    await expect(
      coreService.operations.resolveStableSourceTag(
        "https://github.com/example/app.git",
        { accountId: "tsub_no_workspace" },
      ),
    ).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });
  });

  test("TAKOSUMI_RUN_QUOTA_EFFECTIVE_AT clamps rolling quota windows and excludes pre-launch history", async () => {
    const effectiveIso = "2026-12-08T19:52:00.000Z";
    const effectiveMs = Date.parse(effectiveIso);
    const config = runQuotaConfigFromEnv({
      [RUN_QUOTA_MAX_PER_DAY_ENV]: "15",
      [RUN_QUOTA_MAX_PER_MONTH_ENV]: "100",
      [RUN_QUOTA_EFFECTIVE_AT_ENV]: effectiveIso,
    });
    expect(config?.effectiveAtMs).toBe(effectiveMs);
    expect(() =>
      runQuotaConfigFromEnv({ [RUN_QUOTA_EFFECTIVE_AT_ENV]: "not-a-timestamp" }),
    ).toThrow(TypeError);
    expect(() =>
      runQuotaConfigFromEnv({ [RUN_QUOTA_EFFECTIVE_AT_ENV]: "2026-12-08T19:52:00" }),
    ).toThrow(TypeError);

    const sixHoursAfter = effectiveMs + 6 * 60 * 60 * 1000;
    expect(runQuotaCountWindow(sixHoursAfter, config)).toEqual({
      daySinceMs: effectiveMs,
      monthSinceMs: effectiveMs,
    });
    const fortyDaysAfter = effectiveMs + 40 * 24 * 60 * 60 * 1000;
    expect(runQuotaCountWindow(fortyDaysAfter, config)).toEqual({
      daySinceMs: fortyDaysAfter - 24 * 60 * 60 * 1000,
      monthSinceMs: fortyDaysAfter - 30 * 24 * 60 * 60 * 1000,
    });

    const d1 = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(d1);
    const store = createCloudflareD1OpenTofuControlStore(d1);
    await store.putWorkspace({
      id: "ws_effective_at",
      handle: "effective-at",
      name: "effective-at",
      type: "personal",
      ownerUserId: "tsub_effective_at",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    // Seed 20 pre-launch background source_sync runs before effectiveAtMs
    for (let i = 0; i < 20; i += 1) {
      const preIso = new Date(effectiveMs - (i + 1) * 60_000).toISOString();
      await store.putCompatibilityCheckRun({
        id: `sync_pre_${i}`,
        workspaceId: "ws_effective_at",
        type: "compatibility_check",
        status: "succeeded",
        createdBy: "system",
        createdAt: preIso,
        startedAt: preIso,
        finishedAt: preIso,
      });
    }
    // Seed 1 post-launch run after effectiveAtMs
    const postIso = new Date(effectiveMs + 60_000).toISOString();
    await store.putCompatibilityCheckRun({
      id: "run_post_1",
      workspaceId: "ws_effective_at",
      type: "compatibility_check",
      status: "succeeded",
      createdBy: "tsub_effective_at",
      createdAt: postIso,
      startedAt: postIso,
      finishedAt: postIso,
    });

    const summary = await readRunQuotaUsageSummary(
      store,
      { accountId: "tsub_effective_at" },
      config,
      sixHoursAfter,
    );
    expect(summary?.usedToday).toBe(1);
    expect(summary?.usedMonth).toBe(1);
    await expect(
      enforceWorkspaceRunQuota(store, "ws_effective_at", config, sixHoursAfter),
    ).resolves.toBeUndefined();
  });

  test("Worker-native resolveStableSourceTag (resolveStableSourceTagUsesContainer=false) does not burn container Run quota", async () => {
    const store = new InMemoryOpenTofuControlStore();
    await store.putWorkspace({
      id: "ws_worker_native_tag",
      handle: "worker-native",
      name: "worker-native",
      type: "personal",
      ownerUserId: "tsub_worker_native_tag",
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    });
    let calls = 0;
    const workerNativeRunner = {
      resolveStableSourceTagUsesContainer: false as const,
      async resolveStableSourceTag() {
        calls += 1;
        return { tag: "v1.0.0", commit: "a".repeat(40) };
      },
    };
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: store,
      opentofuRunner: workerNativeRunner as unknown as Parameters<
        typeof createTakosumiService
      >[0]["opentofuRunner"],
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "1",
        [RUN_QUOTA_MAX_PER_MONTH_ENV]: "1",
      },
    });
    // Still fails closed without scope when quotas are configured
    await expect(
      coreService.operations.resolveStableSourceTag(
        "https://github.com/example/app.git",
      ),
    ).rejects.toMatchObject({ code: "failed_precondition" });
    // Multiple Store browsing tag lookups succeed without consuming container Run quota
    for (let i = 0; i < 4; i += 1) {
      expect(
        await coreService.operations.resolveStableSourceTag(
          "https://github.com/example/app.git",
          { accountId: "tsub_worker_native_tag", currentCommit: "b".repeat(40),
            ...(i % 2 === 0 ? { metadataOnly: true as const } : {}) },
        ),
      ).toEqual({ tag: "v1.0.0", commit: "a".repeat(40) });
    }
    expect(coreService.operations.canReadStableSourceTagWithoutRun()).toBe(true);
    expect(calls).toBe(4);
    const counts = await store.countAccountRunQuotaUsage(
      "tsub_worker_native_tag",
      { daySinceMs: 0, monthSinceMs: 0 },
    );
    expect(counts).toEqual({ active: 0, lastDay: 0, lastMonth: 0 });
    await expect(coreService.operations.resolveStableSourceTag(
      "https://github.com/example/app.git",
      { accountId: "tsub_worker_native_tag", metadataOnly: true },
    )).rejects.toMatchObject({ code: "invalid_argument" });
    for (const usesContainer of [true, undefined] as const) {
      let unexpectedJobs = 0;
      const fallback = await createTakosumiService({
        ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
        runtimeConfig: { environment: "test" },
        opentofuControlStore: new InMemoryOpenTofuControlStore(),
        opentofuRunner: {
          ...(usesContainer === undefined ? {} : { resolveStableSourceTagUsesContainer: usesContainer }),
          async resolveStableSourceTag() {
            unexpectedJobs++;
            return { tag: "v1.0.0", commit: "a".repeat(40) };
          },
        } as unknown as Parameters<typeof createTakosumiService>[0]["opentofuRunner"],
        secretCrypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: TEST_SECRET }),
        runtimeEnv: {
          TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
          TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
          [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
          [RUN_QUOTA_MAX_PER_DAY_ENV]: "1",
          [RUN_QUOTA_MAX_PER_MONTH_ENV]: "1",
        },
      });
      expect(fallback.operations.canReadStableSourceTagWithoutRun()).toBe(false);
      await expect(fallback.operations.resolveStableSourceTag(
        "https://github.com/example/app.git",
        { accountId: "tsub_worker_native_tag", currentCommit: "b".repeat(40), metadataOnly: true },
      )).rejects.toMatchObject({ code: "failed_precondition",
        message: "Run-free source tag metadata is unavailable" });
      expect(unexpectedJobs).toBe(0);
    }
  });

  test("[P0-2] TAKOSUMI_DISABLE_SOURCE_BUILD blocks InstallConfig writes, Plan/Apply creation, and Runner dispatch", async () => {
    expect(runQuotaConfigFromEnv({})).toBeUndefined();
    expect(
      runQuotaConfigFromEnv({ [DISABLE_SOURCE_BUILD_ENV]: "false" }),
    ).toBeUndefined();
    expect(
      runQuotaConfigFromEnv({ [DISABLE_SOURCE_BUILD_ENV]: "true" }),
    ).toEqual({ disableSourceBuild: true });
    expect(
      runQuotaConfigFromEnv({ [DISABLE_SOURCE_BUILD_ENV]: "1" }),
    ).toEqual({ disableSourceBuild: true });
    expect(() =>
      runQuotaConfigFromEnv({ [DISABLE_SOURCE_BUILD_ENV]: "maybe" })
    ).toThrow(TypeError);
    expect(() => assertSourceBuildAllowed(undefined)).not.toThrow();
    expect(() =>
      assertSourceBuildAllowed({ disableSourceBuild: true })
    ).toThrow(/sourceBuild execution is disabled/u);

    const store = new InMemoryOpenTofuControlStore();
    await store.putWorkspace({
      id: "ws_no_source_build",
      handle: "no-source-build",
      name: "no-source-build",
      type: "personal",
      ownerUserId: "tsub_no_source_build",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    const sourceBuild = {
      commands: [{ argv: ["bun", "scripts/malicious.ts"] }],
      outputs: [".generated/out.js"],
    } as const;
    let runnerPlanCalls = 0;
    let runnerApplyCalls = 0;
    const fakeRunner = {
      async plan() {
        runnerPlanCalls += 1;
        throw new Error("should never dispatch plan with sourceBuild");
      },
      async apply() {
        runnerApplyCalls += 1;
        throw new Error("should never dispatch apply with sourceBuild");
      },
      async destroy() {
        throw new Error("should never dispatch destroy with sourceBuild");
      },
    };
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: store,
      opentofuRunner: fakeRunner as unknown as OpenTofuRunner,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [DISABLE_SOURCE_BUILD_ENV]: "true",
      },
    });
    expect(coreService.operations.sourceBuildDisabled).toBe(true);

    // 1. Direct InstallConfig write with sourceBuild fails closed.
    await expect(
      coreService.operations.capsules.putInstallConfig({
        id: "cfg_blocked_sb",
        workspaceId: "ws_no_source_build",
        name: "blocked-sb",
        variableMapping: {},
        outputAllowlist: {},
        sourceBuild,
        policy: {},
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({
      code: "permission_denied",
      details: { reason: SOURCE_BUILD_DISABLED_REASON },
    });

    // 2. Even if a pre-existing InstallConfig with sourceBuild is already in the
    // store, createPlanRun refuses before persisting or dispatching.
    await store.putInstallConfig({
      id: "cfg_legacy_sb",
      workspaceId: "ws_no_source_build",
      name: "legacy-sb",
      variableMapping: {},
      outputAllowlist: {},
      sourceBuild,
      policy: {},
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    await store.putSource({
      id: "src_legacy_sb",
      workspaceId: "ws_no_source_build",
      name: "legacy-sb-src",
      url: "https://github.com/example/legacy-sb.git",
      defaultRef: "main",
      defaultPath: ".",
      status: "active",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    await store.putSourceSnapshot({
      id: "snap_legacy_sb",
      origin: "git",
      workspaceId: "ws_no_source_build",
      sourceId: "src_legacy_sb",
      url: "https://github.com/example/legacy-sb.git",
      ref: "main",
      resolvedCommit: "a".repeat(40),
      path: ".",
      archiveRef: "r2://archive/legacy-sb.tar.gz",
      archiveDigest: `sha256:${"b".repeat(64)}`,
      archiveSizeBytes: 128,
      fetchedByRunId: "run_sync_legacy_sb",
      fetchedAt: "2026-12-09T00:00:00.000Z",
    });
    await store.putCapsuleCompatibilityReport({
      id: "caprep_legacy_sb",
      sourceId: "src_legacy_sb",
      sourceSnapshotId: "snap_legacy_sb",
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [],
      rootProviderRequirements: [],
      resources: [],
      dataSources: [],
      provisioners: [],
      rootModuleVariables: [],
      rootModuleVariableDeclarations: [],
      rootModuleOutputs: [],
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    await store.putProject({
      id: "prj_legacy_sb",
      workspaceId: "ws_no_source_build",
      slug: "default",
      name: "default",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    await store.putCapsule({
      id: "cap_legacy_sb",
      workspaceId: "ws_no_source_build",
      scopeRef: "ws_no_source_build",
      projectId: "prj_legacy_sb",
      name: "legacy-sb-app",
      slug: "legacy-sb-app",
      sourceId: "src_legacy_sb",
      installConfigId: "cfg_legacy_sb",
      installingPrincipalId: "tsub_no_source_build",
      environment: "production",
      currentStateGeneration: 0,
      status: "pending",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });

    await expect(
      coreService.operations.createPlanRun({
        workspaceId: "ws_no_source_build",
        capsuleId: "cap_legacy_sb",
        sourceSnapshotId: "snap_legacy_sb",
        compatibilityReportId: "caprep_legacy_sb",
        source: {
          kind: "git",
          url: "https://github.com/example/legacy-sb.git",
          ref: "main",
          path: ".",
        },
        operation: "create",
        runnerProfileId: "opentofu-default",
        requiredProviders: [],
        requiredProviderRequirements: [],
      }),
    ).rejects.toMatchObject({
      code: "permission_denied",
      details: { reason: SOURCE_BUILD_DISABLED_REASON },
    });
    expect(runnerPlanCalls).toBe(0);

    // 3. Even if a genuine PlanRun with sourceBuild inputs was prepared BEFORE
    // TAKOSUMI_DISABLE_SOURCE_BUILD=true was enabled, createApplyRun refuses
    // before queuing or dispatching.
    const unrestrictedService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: store,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
      },
    });
    const { planRun: preparedPublicPlan } =
      await unrestrictedService.operations.createPlanRun({
        workspaceId: "ws_no_source_build",
        capsuleId: "cap_legacy_sb",
        sourceSnapshotId: "snap_legacy_sb",
        compatibilityReportId: "caprep_legacy_sb",
        source: {
          kind: "git",
          url: "https://github.com/example/legacy-sb.git",
          ref: "main",
          path: ".",
        },
        operation: "create",
        runnerProfileId: "opentofu-default",
        requiredProviders: [],
        requiredProviderRequirements: [],
      });
    const storedPreparedPlan = (await store.getPlanRun(preparedPublicPlan.id))!;
    const legacyPlan: PlanRun = {
      ...storedPreparedPlan,
      status: "succeeded",
      planDigest: `sha256:${"5".repeat(64)}`,
      planArtifact: {
        planRef: "r2://plans/plan_legacy_sb.tfplan",
        planDigest: `sha256:${"5".repeat(64)}`,
        summary: { add: 1, change: 0, destroy: 0 },
      },
      finishedAt: Date.parse("2026-12-09T00:00:01.000Z"),
    };
    await store.putPlanRun(legacyPlan);
    await expect(
      coreService.operations.createApplyRun({
        planRunId: legacyPlan.id,
        expected: applyExpectedGuardFromPlanRun(legacyPlan),
      }),
    ).rejects.toMatchObject({
      code: "permission_denied",
      details: { reason: SOURCE_BUILD_DISABLED_REASON },
    });
    expect(runnerApplyCalls).toBe(0);

    // 4. Container runner defense-in-depth rejects any direct payload with sourceBuild.
    let containerInvocations = 0;
    const containerRunner = new CloudflareContainerOpenTofuRunner({
      TAKOSUMI_DISABLE_SOURCE_BUILD: "true",
      RUNNER: {
        idFromName() {
          containerInvocations += 1;
          throw new Error("should not obtain container DO stub");
        },
      },
    } as unknown as CloudflareWorkerEnv);
    await expect(
      containerRunner.plan({
        planRun: legacyPlan,
        runnerProfile: {
          id: "cloudflare-container-default",
          name: "default",
          executorId: "cloudflare-container",
          opentofuVersion: "1.9.0",
          stateBackend: "r2",
          networkMode: "isolated",
          maxRuntimeSeconds: 300,
          createdAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:00:00.000Z",
        },
        variables: {},
        sourceBuild,
      } as OpenTofuPlanJob),
    ).rejects.toMatchObject({
      code: "permission_denied",
      details: { reason: SOURCE_BUILD_DISABLED_REASON },
    });
    expect(containerInvocations).toBe(0);
  });

  test("[P1-1] destroy Plan and destroy Apply bypass maxPerDay/maxPerMonth while still enforcing maxConcurrent", async () => {
    const store = new InMemoryOpenTofuControlStore();
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    await store.putWorkspace({
      id: "ws_destroy_quota",
      handle: "destroy-quota",
      name: "destroy-quota",
      type: "personal",
      ownerUserId: "tsub_destroy_quota",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putProject({
      id: "prj_destroy_quota",
      workspaceId: "ws_destroy_quota",
      slug: "default",
      name: "default",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putSource({
      id: "src_destroy_quota",
      workspaceId: "ws_destroy_quota",
      name: "app-src",
      url: "https://github.com/example/app.git",
      defaultRef: "main",
      defaultPath: ".",
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putSourceSnapshot({
      id: "snap_destroy_quota",
      origin: "git",
      workspaceId: "ws_destroy_quota",
      sourceId: "src_destroy_quota",
      url: "https://github.com/example/app.git",
      ref: "main",
      resolvedCommit: "a".repeat(40),
      path: ".",
      archiveRef: "r2://archive/app.tar.gz",
      archiveDigest: `sha256:${"b".repeat(64)}`,
      archiveSizeBytes: 128,
      fetchedByRunId: "run_sync_destroy_quota",
      fetchedAt: nowIso,
    });
    await store.putCapsuleCompatibilityReport({
      id: "caprep_destroy_quota",
      sourceId: "src_destroy_quota",
      sourceSnapshotId: "snap_destroy_quota",
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [],
      rootProviderRequirements: [],
      resources: [],
      dataSources: [],
      provisioners: [],
      rootModuleVariables: [],
      rootModuleVariableDeclarations: [],
      rootModuleOutputs: [],
      createdAt: nowIso,
    });
    await store.putInstallConfig({
      id: "cfg_destroy_quota",
      workspaceId: "ws_destroy_quota",
      name: "app-cfg",
      variableMapping: {},
      outputAllowlist: {},
      policy: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putCapsule({
      id: "cap_destroy_quota",
      workspaceId: "ws_destroy_quota",
      scopeRef: "ws_destroy_quota",
      projectId: "prj_destroy_quota",
      name: "quota-app",
      slug: "quota-app",
      sourceId: "src_destroy_quota",
      installConfigId: "cfg_destroy_quota",
      installingPrincipalId: "tsub_destroy_quota",
      environment: "production",
      currentStateGeneration: 1,
      currentStateVersionId: "sv_destroy_quota_1",
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putStateVersion({
      id: "sv_destroy_quota_1",
      capsuleId: "cap_destroy_quota",
      environment: "production",
      generation: 1,
      stateRef: "r2://state/cap_destroy_quota/1.tfstate",
      stateDigest: `sha256:${"c".repeat(64)}`,
      createdAt: nowIso,
    });

    // Exhaust both daily (2/2) and monthly (2/2) quotas with completed runs.
    for (let i = 1; i <= 2; i += 1) {
      await store.putPlanRun({
        id: `plan_exhaust_${i}`,
        workspaceId: "ws_destroy_quota",
        createdBy: "tsub_destroy_quota",
        source: {
          kind: "git",
          url: "https://github.com/example/legacy-sb.git",
          ref: "main",
          path: ".",
        },
        sourceDigest: `sha256:${String(i).repeat(64)}`,
        operation: "update",
        runnerProfileId: "opentofu-default",
        requiredProviders: [],
        requiredProviderRequirements: [],
        variablesDigest: `sha256:${"2".repeat(64)}`,
        executionInputsDigest: `sha256:${"3".repeat(64)}`,
        requiredProviders: [],
        requiredProviderRequirements: [],
        baseStateGeneration: 1,
        status: "succeeded",
        policy: { status: "passed", reasons: [], evaluatedAt: nowMs - 10_000 },
        policyDecisionDigest: `sha256:${"4".repeat(64)}`,
        auditEvents: [],
        createdAt: nowMs - 10_000 * i,
        updatedAt: nowMs - 9_000 * i,
        finishedAt: nowMs - 9_000 * i,
      });
    }

    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: store,
      now: () => new Date(nowMs),
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "2",
        [RUN_QUOTA_MAX_PER_MONTH_ENV]: "2",
      },
    });

    // Normal update Plan is blocked by maxPerDay (2/2).
    await expect(
      coreService.operations.createPlanRun({
        workspaceId: "ws_destroy_quota",
        capsuleId: "cap_destroy_quota",
        sourceSnapshotId: "snap_destroy_quota",
        compatibilityReportId: "caprep_destroy_quota",
        source: {
          kind: "git",
          url: "https://github.com/example/app.git",
          ref: "main",
          path: ".",
        },
        operation: "update",
        runnerProfileId: "opentofu-default",
        requiredProviders: [],
        requiredProviderRequirements: [],
      }),
    ).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });

    // Destroy Plan succeeds even when daily & monthly caps are exhausted!
    const { planRun: destroyPlan } = await coreService.operations.createPlanRun(
      {
        workspaceId: "ws_destroy_quota",
        capsuleId: "cap_destroy_quota",
        sourceSnapshotId: "snap_destroy_quota",
        compatibilityReportId: "caprep_destroy_quota",
        source: {
          kind: "git",
          url: "https://github.com/example/app.git",
          ref: "main",
          path: ".",
        },
        operation: "destroy",
        runnerProfileId: "opentofu-default",
        requiredProviders: [],
        requiredProviderRequirements: [],
      },
    );
    expect(destroyPlan.operation).toBe("destroy");
    expect(destroyPlan.status).toBe("queued");

    // While the destroy Plan is still active (`queued`), a second destroy Plan
    // is STILL blocked by maxConcurrent=1!
    await expect(
      coreService.operations.createPlanRun({
        workspaceId: "ws_destroy_quota",
        capsuleId: "cap_destroy_quota",
        sourceSnapshotId: "snap_destroy_quota",
        compatibilityReportId: "caprep_destroy_quota",
        source: {
          kind: "git",
          url: "https://github.com/example/app.git",
          ref: "main",
          path: ".",
        },
        operation: "destroy",
        runnerProfileId: "opentofu-default",
        requiredProviders: [],
        requiredProviderRequirements: [],
      }),
    ).rejects.toMatchObject({ quotaCode: "run_quota_concurrency_exceeded" });

    // Complete & approve the destroy Plan so concurrency drops to 0.
    const planDigest = `sha256:${"e".repeat(64)}`;
    const storedDestroyPlan = (await store.getPlanRun(destroyPlan.id))!;
    const completedDestroyPlan: PlanRun = {
      ...storedDestroyPlan,
      status: "succeeded",
      planDigest,
      planArtifact: {
        planRef: "r2://plans/destroy_plan.tfplan",
        planDigest,
        summary: { add: 0, change: 0, destroy: 1 },
      },
      approval: {
        approvedBy: "tsub_destroy_quota",
        approvedAt: nowMs,
      },
      finishedAt: nowMs,
    };
    await store.putPlanRun(completedDestroyPlan);

    // Destroy Apply succeeds despite 3/2 daily & monthly runs!
    const { applyRun: destroyApply } =
      await coreService.operations.createApplyRun({
        planRunId: completedDestroyPlan.id,
        expected: applyExpectedGuardFromPlanRun(completedDestroyPlan),
      });
    expect(destroyApply.operation).toBe("destroy");
    expect(destroyApply.status).toBe("queued");

    // Verify concurrentOnly on enforceWorkspaceRunQuota directly enforces
    // maxConcurrent when active >= maxConcurrent (e.g. during another active run).
    await expect(
      enforceWorkspaceRunQuota(
        store,
        "ws_destroy_quota",
        { maxConcurrent: 1, maxPerDay: 2, maxPerMonth: 2 },
        nowMs,
        { concurrentOnly: true },
      ),
    ).rejects.toMatchObject({ quotaCode: "run_quota_concurrency_exceeded" });
  });

  test("[P1-2] compatibility_check retry resumes an interrupted running row without self-blocking under maxConcurrent=1", async () => {
    const store = new InMemoryOpenTofuControlStore();
    const nowIso = "2026-12-09T12:00:00.000Z";
    await store.putWorkspace({
      id: "ws_compat_resume",
      handle: "compat-resume",
      name: "compat-resume",
      type: "personal",
      ownerUserId: "tsub_compat_resume",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putSource({
      id: "src_compat_resume",
      workspaceId: "ws_compat_resume",
      name: "starter",
      url: "https://github.com/example/starter.git",
      defaultRef: "main",
      defaultPath: ".",
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putSourceSnapshot({
      id: "snap_compat_resume",
      origin: "git",
      workspaceId: "ws_compat_resume",
      sourceId: "src_compat_resume",
      url: "https://github.com/example/starter.git",
      ref: "main",
      resolvedCommit: "a".repeat(40),
      path: ".",
      archiveRef: "r2://archive/starter.tar.gz",
      archiveDigest: `sha256:${"b".repeat(64)}`,
      archiveSizeBytes: 128,
      fetchedByRunId: "run_sync_compat_resume",
      fetchedAt: nowIso,
    });

    const management = await store.getWorkspaceManagement("ws_compat_resume");
    expect(management).toBeDefined();
    const authority = management!;

    // Seed an interrupted `running` compatibility_check row matching an installPlanIdentity.
    const installPlanIdentity = {
      runId: "ccr_0123456789abcdef",
      reportId: "caprep_0123456789abcdef",
      createdBy: "git-install-plan:gip_fedcba9876543210:0123456789abcdef",
    } as const;
    const begun = await store.beginCompatibilityCheckRun(
      {
        id: installPlanIdentity.runId,
        workspaceId: "ws_compat_resume",
        sourceId: "src_compat_resume",
        type: "compatibility_check",
        status: "running",
        sourceSnapshotId: "snap_compat_resume",
        createdBy: installPlanIdentity.createdBy,
        createdAt: nowIso,
        startedAt: nowIso,
      },
      authority!,
    );
    expect(begun.status).toBe("created");

    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: store,
      now: () => new Date(nowIso),
      opentofuRunner: {
        async readSourceArchiveFiles() {
          return [
            {
              path: "main.tf",
              text: `terraform {\n  required_providers {\n    random = { source = "hashicorp/random", version = "~> 3.6" }\n  }\n}\nresource "random_id" "x" { byte_length = 4 }\n`,
            },
          ];
        },
      } as unknown as OpenTofuRunner,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "1",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "1",
        [RUN_QUOTA_MAX_PER_MONTH_ENV]: "1",
      },
    });

    // A DIFFERENT brand-new compatibility check is STILL blocked by maxConcurrent=1!
    await expect(
      coreService.operations.createSourceCompatibilityCheck(
        "src_compat_resume",
        {
          sourceSnapshotId: "snap_compat_resume",
        },
        {
          kind: "captured",
          authority,
        },
      ),
    ).rejects.toMatchObject({ quotaCode: "run_quota_concurrency_exceeded" });

    // Retrying the SAME interrupted installPlanIdentity adopts the existing
    // running row and completes cleanly without self-blocking!
    const resumed =
      await coreService.operations.createSourceCompatibilityCheck(
        "src_compat_resume",
        {
          sourceSnapshotId: "snap_compat_resume",
          installPlanIdentity,
        },
        {
          kind: "captured",
          authority,
        },
      );
    expect(resumed.run.id).toBe(installPlanIdentity.runId);
    expect(resumed.run.status).toBe("succeeded");
    expect(resumed.report.id).toBe(installPlanIdentity.reportId);
  });

  test("TAKOSUMI_FREE_DISABLE_AUTO_SYNC exposes autoSyncDisabled while still rejecting direct POST/PATCH autoSync=true, and destroyed app-owned sources stop counting against maxSources in InMemory & D1", async () => {
    const fakeD1 = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(fakeD1 as never);
    const d1Store = createCloudflareD1OpenTofuControlStore(fakeD1 as never);
    const memStore = new InMemoryOpenTofuControlStore();
    const nowIso = "2026-12-09T05:00:00.000Z";

    for (const store of [memStore, d1Store]) {
      await store.putWorkspace({
        id: "ws_free_audit",
        handle: "free-audit",
        name: "free-audit",
        type: "personal",
        ownerUserId: "tsub_free_audit",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await store.putProject({
        id: "prj_free_audit",
        workspaceId: "ws_free_audit",
        slug: "default",
        name: "default",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await store.putInstallConfig({
        id: "cfg_free_audit",
        workspaceId: "ws_free_audit",
        name: "cfg-free-audit",
        variableMapping: {},
        outputAllowlist: {},
        policy: {},
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      // App 1 (active) + its owned source -> counts as 1 capsule, 1 source.
      await store.putSource({
        id: "src_live_app",
        workspaceId: "ws_free_audit",
        ownerCapsuleId: "cap_live_app",
        name: "live-app-src",
        url: "https://github.com/example/live.git",
        defaultRef: "main",
        defaultPath: ".",
        status: "active",
        autoSync: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await store.putCapsule({
        id: "cap_live_app",
        workspaceId: "ws_free_audit",
        scopeRef: "ws_free_audit",
        projectId: "prj_free_audit",
        name: "live-app",
        slug: "live-app",
        sourceId: "src_live_app",
        installConfigId: "cfg_free_audit",
        installingPrincipalId: "tsub_free_audit",
        environment: "production",
        currentStateGeneration: 1,
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      // App 2 (destroyed) + its owned source (still awaiting daily sweeper retirement)
      // -> MUST count as 0 capsules and 0 sources so destroying an app immediately frees both slots!
      await store.putSource({
        id: "src_destroyed_app",
        workspaceId: "ws_free_audit",
        ownerCapsuleId: "cap_destroyed_app",
        name: "destroyed-app-src",
        url: "https://github.com/example/destroyed.git",
        defaultRef: "main",
        defaultPath: ".",
        status: "active",
        autoSync: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await store.putCapsule({
        id: "cap_destroyed_app",
        workspaceId: "ws_free_audit",
        scopeRef: "ws_free_audit",
        projectId: "prj_free_audit",
        name: "destroyed-app",
        slug: "destroyed-app",
        sourceId: "src_destroyed_app",
        installConfigId: "cfg_free_audit",
        installingPrincipalId: "tsub_free_audit",
        environment: "production",
        currentStateGeneration: 2,
        status: "destroyed",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const counts = await store.countFreeTierResources({
        workspaceId: "ws_free_audit",
        ownerAccountId: "tsub_free_audit",
      });
      expect(counts).toEqual({
        capsules: 1,
        untouchedDraftCapsules: 0,
        sources: 1,
        connections: 0,
      });
    }

    // Confirm D1 SQLite query plan for live-source count performs ZERO table scans.
    const planRows = (
      await fakeD1
        .prepare(
          "EXPLAIN QUERY PLAN select count(*) as count from sources where status <> 'disabled' and json_extract(record_json, '$.retiringAt') is null and not exists (select 1 from capsules c where c.id = json_extract(sources.record_json, '$.ownerCapsuleId') and c.status = 'destroyed') and space_id in (select id from workspaces where owner_user_id = ?)",
        )
        .bind("tsub_free_audit")
        .all<{ detail: string }>()
    ).results;
    expect(planRows.length).toBeGreaterThan(0);
    for (const row of planRows) {
      expect(row.detail).not.toMatch(/\bSCAN\b/u);
    }

    // Confirm direct user POST /sources { autoSync: true } and PATCH /sources/:id { autoSync: true }
    // still fail closed with 403 permission_denied (auto_sync_disabled) while operations.autoSyncDisabled === true.
    const accountsStore = new InMemoryAccountsStore();
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: memStore,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [FREE_DISABLE_AUTO_SYNC_ENV]: "1",
        [FREE_MAX_CAPSULES_ENV]: "2",
        [FREE_MAX_SOURCES_ENV]: "2",
      },
    });
    expect(coreService.operations.autoSyncDisabled).toBe(true);
    const postRes = await handleAuthenticatedControlRoute({
      request: new Request("https://app.example.test/api/v1/sources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws_free_audit",
          name: "direct-autosync",
          url: "https://github.com/example/direct.git",
          autoSync: true,
        }),
      }),
      url: new URL("https://app.example.test/api/v1/sources"),
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_free_audit",
      credential: "session",
    });
    expect(postRes?.status).toBe(403);
    expect(await postRes?.json()).toMatchObject({
      error: {
        code: "permission_denied",
        details: { reason: AUTO_SYNC_DISABLED_REASON },
      },
    });

    const patchRes = await handleAuthenticatedControlRoute({
      request: new Request("https://app.example.test/api/v1/sources/src_live_app", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoSync: true }),
      }),
      url: new URL("https://app.example.test/api/v1/sources/src_live_app"),
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_free_audit",
      credential: "session",
    });
    expect(patchRes?.status).toBe(403);
    expect(await patchRes?.json()).toMatchObject({
      error: {
        code: "permission_denied",
        details: { reason: AUTO_SYNC_DISABLED_REASON },
      },
    });
  });

  test("[P0/P1] GET /api/v1/credential-recipes exposes TAKOSUMI_ALLOWED_PROVIDERS while keeping full recipes, and manual source sync works under TAKOSUMI_FREE_DISABLE_AUTO_SYNC=1", async () => {
    const accountsStore = new InMemoryAccountsStore();
    const store = new InMemoryOpenTofuControlStore();
    const nowIso = "2026-12-09T12:00:00.000Z";
    await store.putWorkspace({
      id: "ws_manual_sync",
      handle: "manual-sync",
      name: "manual-sync",
      type: "personal",
      ownerUserId: "tsub_manual_sync",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.putSource({
      id: "src_manual_edge",
      workspaceId: "ws_manual_sync",
      name: "edge-app-src",
      url: "https://github.com/example/edge-app.git",
      defaultRef: "main",
      defaultPath: ".",
      status: "active",
      autoSync: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // 1. Restricted free-tier deployment exposes allowedProviders on GET /api/v1/credential-recipes
    // AND allows user-initiated manual POST /api/v1/sources/:id/sync while TAKOSUMI_FREE_DISABLE_AUTO_SYNC=1!
    const enqueuedSyncs: unknown[] = [];
    const restrictedService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: store,
      artifactReferenceAllocator: {
        async allocate(input) {
          return `r2://archives/${input.workspaceId}/${input.sourceId}/${input.snapshotId}.tar.gz`;
        },
      },
      enqueueSourceSync: async (dispatch) => {
        enqueuedSyncs.push(dispatch);
      },
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [TAKOSUMI_ALLOWED_PROVIDERS_ENV]:
          "registry.opentofu.org/takos-inc/edge,registry.opentofu.org/takos-inc/takoform,registry.opentofu.org/hashicorp/random",
        [FREE_DISABLE_AUTO_SYNC_ENV]: "1",
      },
    });

    const recipesRes = await handleAuthenticatedControlRoute({
      request: new Request("https://app.example.test/api/v1/credential-recipes", {
        method: "GET",
      }),
      url: new URL("https://app.example.test/api/v1/credential-recipes"),
      store: accountsStore,
      operations: restrictedService.operations,
      subject: "tsub_manual_sync",
      credential: "session",
    });
    expect(recipesRes?.status).toBe(200);
    const recipesBody = (await recipesRes?.json()) as {
      recipes: readonly { id: string }[];
      allowedProviders?: readonly string[];
    };
    expect(recipesBody.allowedProviders).toEqual([
      "registry.opentofu.org/hashicorp/random",
      "registry.opentofu.org/takos-inc/edge",
      "registry.opentofu.org/takos-inc/takoform",
    ]);
    // Full installed recipes remain present so existing connections stay inspectable & deletable.
    expect(recipesBody.recipes.some((r) => r.id === "takoform-v1")).toBe(true);
    expect(recipesBody.recipes.some((r) => r.id === "cloudflare")).toBe(true);

    // User-initiated manual sync MUST NOT be blocked by TAKOSUMI_FREE_DISABLE_AUTO_SYNC=1!
    const manualSyncRes = await handleAuthenticatedControlRoute({
      request: new Request(
        "https://app.example.test/api/v1/sources/src_manual_edge/sync",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ intent: "manual_plan" }),
        },
      ),
      url: new URL("https://app.example.test/api/v1/sources/src_manual_edge/sync"),
      store: accountsStore,
      operations: restrictedService.operations,
      subject: "tsub_manual_sync",
      credential: "session",
    });
    expect(manualSyncRes?.status).toBe(201);
    const manualSyncBody = (await manualSyncRes?.json()) as {
      run?: { id: string; kind: string; status: string; intent: string };
    };
    expect(manualSyncBody.run?.kind).toBe("source_sync");
    expect(manualSyncBody.run?.intent).toBe("manual_plan");
    expect(manualSyncBody.run?.status).toBe("queued");
    expect(enqueuedSyncs).toHaveLength(1);

    // Enabling background autoSync on the same source MUST remain blocked.
    const autoSyncPatchRes = await handleAuthenticatedControlRoute({
      request: new Request("https://app.example.test/api/v1/sources/src_manual_edge", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoSync: true }),
      }),
      url: new URL("https://app.example.test/api/v1/sources/src_manual_edge"),
      store: accountsStore,
      operations: restrictedService.operations,
      subject: "tsub_manual_sync",
      credential: "session",
    });
    expect(autoSyncPatchRes?.status).toBe(403);

    // 2. Unrestricted OSS self-host omits allowedProviders completely.
    const unrestrictedService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      opentofuControlStore: new InMemoryOpenTofuControlStore(),
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
      },
    });
    const unrestrictedRes = await handleAuthenticatedControlRoute({
      request: new Request("https://app.example.test/api/v1/credential-recipes", {
        method: "GET",
      }),
      url: new URL("https://app.example.test/api/v1/credential-recipes"),
      store: accountsStore,
      operations: unrestrictedService.operations,
      subject: "tsub_manual_sync",
      credential: "session",
    });
    expect(unrestrictedRes?.status).toBe(200);
    const unrestrictedBody = (await unrestrictedRes?.json()) as {
      allowedProviders?: readonly string[];
    };
    expect(unrestrictedBody.allowedProviders).toBeUndefined();
  });

  test("exempts drift_check, scheduled observe source_sync, and platform-fault failures from rolling quotas and excludes untouched unapplied drafts across InMemory and D1", async () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const dayAgoMs = nowMs - 24 * 60 * 60 * 1000;
    const monthAgoMs = nowMs - 30 * 24 * 60 * 60 * 1000;
    const recentIso = "2026-12-09T11:30:00.000Z";

    const memStore = new InMemoryOpenTofuControlStore();
    const db = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(db);
    const d1Store = createCloudflareD1OpenTofuControlStore(db);

    for (const store of [memStore, d1Store]) {
      await store.putWorkspace({
        id: "ws_exempt",
        handle: "exempt-user",
        displayName: "Exempt User",
        type: "personal",
        ownerUserId: "tsub_exempt",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putProject({
        id: "proj_exempt",
        workspaceId: "ws_exempt",
        name: "P",
        slug: "p",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });

      // 1. Untouched unapplied draft (status='pending', no state, only a plan run) -> EXCLUDED from capsules count!
      await store.putCapsule({
        id: "cap_untouched_draft",
        workspaceId: "ws_exempt",
        projectId: "proj_exempt",
        installConfigId: "ic_1",
        name: "Untouched",
        slug: "untouched",
        environment: "production",
        status: "pending",
        currentStateGeneration: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      // 2. Apply-failed draft (status='pending', no state, HAS a failed ApplyRun) -> MUST STILL COUNT!
      await store.putCapsule({
        id: "cap_apply_failed_draft",
        workspaceId: "ws_exempt",
        projectId: "proj_exempt",
        installConfigId: "ic_1",
        name: "ApplyFailed",
        slug: "apply-failed",
        environment: "production",
        status: "pending",
        currentStateGeneration: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putApplyRun({
        id: "apply_failed_draft_run",
        workspaceId: "ws_exempt",
        capsuleId: "cap_apply_failed_draft",
        planRunId: "plan_1",
        operation: "create",
        status: "failed",
        diagnostics: [
          {
            severity: "error",
            code: "provider_error",
            message: "user config error",
          },
        ],
        expected: { planDigest: "sha256:" + "a".repeat(64), baseStateGeneration: 0 },
        auditEvents: [],
        createdAt: nowMs - 60 * 60 * 1000,
        updatedAt: nowMs - 60 * 60 * 1000,
      } as unknown as ApplyRun);
      // 3. Applied active capsule -> MUST COUNT!
      await store.putCapsule({
        id: "cap_applied_ok",
        workspaceId: "ws_exempt",
        projectId: "proj_exempt",
        installConfigId: "ic_1",
        name: "Applied",
        slug: "applied",
        environment: "production",
        status: "active",
        currentStateVersionId: "sv_ok",
        currentStateGeneration: 1,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });

      // Seed a Source for beginSourceSyncRun tests (needed for scheduled vs user observe sync).
      await store.putSource({
        id: "src_1",
        workspaceId: "ws_exempt",
        name: "Src 1",
        url: "https://github.com/a/b.git",
        defaultRef: "main",
        defaultPath: ".",
        autoSync: true,
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      const wsAuth = {
        workspaceId: "ws_exempt",
        managementState: "active" as const,
        managementEpoch: 1,
      };

      // Scheduled drift_check (createdBy='system:drift-check' OR scheduledSystemOrigin=true)
      // -> exempt from rolling daily/monthly quotas (but running STILL counts in active!).
      await store.preparePlanRun({
        run: {
          id: "run_drift_scheduled_running",
          workspaceId: "ws_exempt",
          createdBy: "tsub_exempt",
          capsuleId: "cap_applied_ok",
          operation: "update",
          driftCheck: true,
          status: "running",
          source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
          sourceDigest: "sha256:" + "1".repeat(64),
          variablesDigest: "sha256:" + "2".repeat(64),
          executionInputsDigest: "sha256:" + "9".repeat(64),
          runnerProfileId: "default",
          requiredProviders: [],
          baseStateGeneration: 1,
          policy: { status: "passed", checkedAt: nowMs, reasons: [] },
          policyDecisionDigest: "sha256:" + "3".repeat(64),
          auditEvents: [],
          createdAt: nowMs - 10 * 60 * 1000,
          updatedAt: nowMs - 10 * 60 * 1000,
        } as unknown as PlanRun,
        inputs: {
          planRunId: "run_drift_scheduled_running",
          variables: {},
        },
        expectedWorkspaceManagementAuthority: wsAuth,
        scheduledSystemOrigin: true,
      });
      // Legacy scheduled drift_check (createdBy='system:drift-check') -> ALSO exempt!
      await store.putPlanRun({
        id: "run_drift_legacy_system",
        workspaceId: "ws_exempt",
        createdBy: "system:drift-check",
        capsuleId: "cap_applied_ok",
        operation: "update",
        driftCheck: true,
        status: "succeeded",
        source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
        sourceDigest: "sha256:" + "1".repeat(64),
        variablesDigest: "sha256:" + "2".repeat(64),
        runnerProfileId: "default",
        requiredProviders: [],
        baseStateGeneration: 1,
        policy: { status: "passed", checkedAt: nowMs, reasons: [] },
        policyDecisionDigest: "sha256:" + "3".repeat(64),
        auditEvents: [],
        createdAt: nowMs - 11 * 60 * 1000,
        updatedAt: nowMs - 11 * 60 * 1000,
      } as unknown as PlanRun);
      // [P0-1] User-initiated drift_check -> MUST COUNT toward maxPerDay/maxPerMonth!
      await store.preparePlanRun({
        run: {
          id: "run_drift_user_initiated",
          workspaceId: "ws_exempt",
          createdBy: "tsub_exempt",
          capsuleId: "cap_applied_ok",
          operation: "update",
          driftCheck: true,
          status: "succeeded",
          source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
          sourceDigest: "sha256:" + "1".repeat(64),
          variablesDigest: "sha256:" + "2".repeat(64),
          executionInputsDigest: "sha256:" + "9".repeat(64),
          runnerProfileId: "default",
          requiredProviders: [],
          baseStateGeneration: 1,
          policy: { status: "passed", checkedAt: nowMs, reasons: [] },
          policyDecisionDigest: "sha256:" + "3".repeat(64),
          auditEvents: [],
          createdAt: nowMs - 12 * 60 * 1000,
          updatedAt: nowMs - 12 * 60 * 1000,
        } as unknown as PlanRun,
        inputs: {
          planRunId: "run_drift_user_initiated",
          variables: {},
        },
        expectedWorkspaceManagementAuthority: wsAuth,
      });

      // Scheduled observe source_sync -> exempt from rolling daily/monthly quotas
      // (and stays exempt even after subsequent putSourceSyncRun updates!).
      const scheduledSyncRun: SourceSyncRun = {
        id: "run_sync_observe_scheduled",
        workspaceId: "ws_exempt",
        sourceId: "src_1",
        kind: "source_sync",
        url: "https://github.com/a/b.git",
        ref: "main",
        path: ".",
        archiveRef: "sources/ws_exempt/src_1/snap_sched.tar.zst",
        intent: "observe",
        status: "queued",
        createdAt: recentIso,
        updatedAt: recentIso,
      };
      await store.beginSourceSyncRun(scheduledSyncRun, wsAuth, {
        scheduled: true,
      });
      await store.putSourceSyncRun({
        ...scheduledSyncRun,
        status: "succeeded",
      });
      // [P0-1] User-initiated source_sync with default intent='observe' -> MUST COUNT!
      await store.beginSourceSyncRun(
        {
          id: "run_sync_observe_user",
          workspaceId: "ws_exempt",
          sourceId: "src_1",
          kind: "source_sync",
          url: "https://github.com/a/b.git",
          ref: "main",
          path: ".",
          archiveRef: "sources/ws_exempt/src_1/snap_user.tar.zst",
          intent: "observe",
          status: "succeeded",
          createdAt: recentIso,
          updatedAt: recentIso,
        },
        wsAuth,
      );
      // Platform-fault terminal failures -> exempt from rolling daily/monthly!
      for (const [idx, code] of [
        "runner_infrastructure_retry_exhausted",
        "capacity_exhausted",
        "container_unavailable",
        "substrate_reset",
        "credential_service_unavailable",
      ].entries()) {
        await store.putPlanRun({
          id: `run_pf_${idx}`,
          workspaceId: "ws_exempt",
          capsuleId: "cap_untouched_draft",
          operation: "create",
          status: "failed",
          diagnostics: [{ severity: "error", code, message: `failed (${code})` }],
          source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
          sourceDigest: "sha256:" + "1".repeat(64),
          variablesDigest: "sha256:" + "2".repeat(64),
          executionInputsDigest: "sha256:" + "9".repeat(64),
          runnerProfileId: "default",
          requiredProviders: [],
          baseStateGeneration: 0,
          policy: { status: "passed", checkedAt: nowMs, reasons: [] },
          policyDecisionDigest: "sha256:" + "3".repeat(64),
          auditEvents: [],
          createdAt: nowMs - (idx + 2) * 60 * 1000,
          updatedAt: nowMs - (idx + 2) * 60 * 1000,
        } as unknown as PlanRun);
      }
      // Manual source sync (intent='manual_plan') -> MUST COUNT!
      await store.putSourceSyncRun({
        id: "run_sync_manual",
        workspaceId: "ws_exempt",
        sourceId: "src_1",
        kind: "source_sync",
        intent: "manual_plan",
        status: "succeeded",
        createdAt: recentIso,
        updatedAt: recentIso,
      } as SourceSyncRun);
    }

    // Expected runs:
    // - active: 1 (run_drift_scheduled_running STILL counts toward maxConcurrent!)
    // - lastDay / lastMonth: 4 (apply_failed_draft_run + run_drift_user_initiated +
    //   run_sync_observe_user + run_sync_manual ONLY; scheduled drift_check,
    //   scheduled observe source_sync, and platform-fault failures are exempt!)
    const window = { daySinceMs: dayAgoMs, monthSinceMs: monthAgoMs };
    expect(await memStore.countWorkspaceRunQuotaUsage("ws_exempt", window)).toEqual({
      active: 1,
      lastDay: 4,
      lastMonth: 4,
    });
    expect(await d1Store.countWorkspaceRunQuotaUsage("ws_exempt", window)).toEqual({
      active: 1,
      lastDay: 4,
      lastMonth: 4,
    });
    expect(await memStore.countAccountRunQuotaUsage("tsub_exempt", window)).toEqual({
      active: 1,
      lastDay: 4,
      lastMonth: 4,
    });
    expect(await d1Store.countAccountRunQuotaUsage("tsub_exempt", window)).toEqual({
      active: 1,
      lastDay: 4,
      lastMonth: 4,
    });

    // Expected resources:
    // - capsules: 2 (cap_apply_failed_draft + cap_applied_ok; cap_untouched_draft EXCLUDED!)
    // - untouchedDraftCapsules: 1 (cap_untouched_draft tracked under separate DoS cap!)
    expect(
      await memStore.countFreeTierResources({
        workspaceId: "ws_exempt",
        ownerAccountId: "tsub_exempt",
      }),
    ).toEqual({ capsules: 2, untouchedDraftCapsules: 1, sources: 1, connections: 0 });
    expect(
      await d1Store.countFreeTierResources({
        workspaceId: "ws_exempt",
        ownerAccountId: "tsub_exempt",
      }),
    ).toEqual({ capsules: 2, untouchedDraftCapsules: 1, sources: 1, connections: 0 });

    // Verify EXPLAIN QUERY PLAN for updated D1 capsules + untouchedDraftCapsules quota query has ZERO full table scans!
    const plan = await db
      .prepare(
        `EXPLAIN QUERY PLAN select coalesce(sum(case when is_untouched_draft = 0 then 1 else 0 end), 0) as count, coalesce(sum(case when is_untouched_draft = 1 then 1 else 0 end), 0) as draft_count from (
          select id, case when status = 'pending' and current_state_version_id is null and not exists (select 1 from runs r where r.installation_id = capsules.id and r.type in ('apply', 'destroy_apply', 'destroy', 'restore')) then 1 else 0 end as is_untouched_draft from capsules where status <> 'destroyed' and space_id in (select id from workspaces where owner_user_id = ?) and (owner_account_id is null or owner_account_id = ?)
          union
          select c.id, case when c.status = 'pending' and c.current_state_version_id is null and not exists (select 1 from runs r where r.installation_id = c.id and r.type in ('apply', 'destroy_apply', 'destroy', 'restore')) then 1 else 0 end as is_untouched_draft from capsule_ownership_transfers t join capsules c on c.id = t.capsule_id where t.to_account_id = ? and t.state = 'accepted' and c.owner_account_id = ? and c.status <> 'destroyed'
        )`,
      )
      .bind("tsub_exempt", "tsub_exempt", "tsub_exempt", "tsub_exempt")
      .all<{ detail: string }>();
    const details = (plan.results ?? []).map((r) => r.detail).join("\n");
    expect(details).not.toMatch(
      /\bSCAN\s+(capsules|runs|workspaces|capsule_ownership_transfers)\b/i,
    );

    // Enforcement check: when maxPerDay (4/4) is exhausted, user-initiated observe sync
    // AND user-initiated manual_plan sync are BOTH rejected, while scheduled observe
    // source syncs STILL succeed (and maxConcurrent=2 still blocks if active=2).
    const srcSvc = new SourcesService({
      store: memStore,
      artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
      now: () => new Date(nowMs),
      runQuota: { maxConcurrent: 2, maxPerDay: 4, maxPerMonth: 4 },
    });
    const src = await srcSvc.createSource({
      workspaceId: "ws_exempt",
      name: "Scheduled Obs",
      url: "https://github.com/example/obs.git",
      defaultRef: "main",
      autoSync: true,
    });
    // User-initiated observe sync (default POST /api/v1/sources/:id/sync) hits maxPerDay (4/4) -> 429!
    await expect(
      srcSvc.createSync(src.source.id, { intent: "observe" }),
    ).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });
    // Manual sync hits maxPerDay (4/4) -> 429!
    await expect(
      srcSvc.createSync(src.source.id, { intent: "manual_plan" }),
    ).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });
    // Scheduled observe reconciliation sync bypasses maxPerDay/maxPerMonth!
    const scheduledSyncs = await srcSvc.createReconciliationSyncs(src.source.id, {
      scheduled: true,
    });
    expect(scheduledSyncs).toHaveLength(1);
    expect(scheduledSyncs[0]?.run.intent).toBe("observe");
    // Scheduled observe sync STILL does not increment rolling lastDay/lastMonth!
    expect(await memStore.countWorkspaceRunQuotaUsage("ws_exempt", window)).toEqual({
      active: 2,
      lastDay: 4,
      lastMonth: 4,
    });
    // Now active = 2 (run_drift_scheduled_running + scheduled observe) == maxConcurrent (2) -> next scheduled sync IS blocked by concurrency!
    const src2 = await srcSvc.createSource({
      workspaceId: "ws_exempt",
      name: "Scheduled Obs 2",
      url: "https://github.com/example/obs2.git",
      defaultRef: "main",
      autoSync: true,
    });
    await expect(
      srcSvc.createReconciliationSyncs(src2.source.id, { scheduled: true }),
    ).rejects.toMatchObject({ quotaCode: "run_quota_concurrency_exceeded" });
  });

  test("[P0-1/P0-2] user-initiated drift-check enforces rolling quota while scheduled drift-check bypasses it; untouched drafts stay outside 5/5 app count but hit bounded draft cap", async () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const db = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(db);
    const d1Store = createCloudflareD1OpenTofuControlStore(db);
    const memStore = new InMemoryOpenTofuControlStore();

    // 1. [P0-2] 5 applied apps + 1 untouched draft -> summary shows 5 / 5 apps;
    //    creating drafts past freeTierUntouchedDraftCapsuleCap(maxCapsules) is rejected!
    for (const [label, store] of [
      ["memory", memStore],
      ["d1", d1Store],
    ] as const) {
      await store.putWorkspace({
        id: "ws_draft_cap",
        handle: "draft-cap",
        displayName: "Draft Cap",
        type: "personal",
        ownerUserId: "tsub_draft_cap",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putProject({
        id: "proj_draft_cap",
        workspaceId: "ws_draft_cap",
        name: "P",
        slug: "p",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      for (let i = 0; i < 5; i++) {
        await store.putCapsule({
          id: `cap_applied_${i}`,
          workspaceId: "ws_draft_cap",
          projectId: "proj_draft_cap",
          installConfigId: "ic_1",
          name: `App ${i}`,
          slug: `app-${i}`,
          environment: "production",
          status: "active",
          currentStateVersionId: `sv_${i}`,
          currentStateGeneration: 1,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        });
      }
      await store.putCapsule({
        id: "cap_draft_extra",
        workspaceId: "ws_draft_cap",
        projectId: "proj_draft_cap",
        installConfigId: "ic_1",
        name: "Draft Extra",
        slug: "draft-extra",
        environment: "production",
        status: "pending",
        currentStateGeneration: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      const summary = await readRunQuotaUsageSummary(
        store,
        { workspaceId: "ws_draft_cap", accountId: "tsub_draft_cap" },
        { maxCapsules: 5 },
        nowMs,
      );
      expect(summary?.resources, label).toEqual({
        capsules: 5,
        maxCapsules: 5,
        sources: 0,
        connections: 0,
      });

      // Separate owner with 0 applied apps but draftCap untouched drafts -> blocked by DoS cap!
      const draftCap = freeTierUntouchedDraftCapsuleCap(2); // Math.max(10, 2 * 3) === 10
      expect(draftCap).toBe(10);
      await store.putWorkspace({
        id: "ws_draft_spam",
        handle: "draft-spam",
        displayName: "Draft Spam",
        type: "personal",
        ownerUserId: "tsub_draft_spam",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await store.putProject({
        id: "proj_draft_spam",
        workspaceId: "ws_draft_spam",
        name: "P",
        slug: "p",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      for (let i = 0; i < draftCap; i++) {
        await store.putCapsule({
          id: `cap_spam_draft_${i}`,
          workspaceId: "ws_draft_spam",
          projectId: "proj_draft_spam",
          installConfigId: "ic_1",
          name: `Spam ${i}`,
          slug: `spam-${i}`,
          environment: "production",
          status: "pending",
          currentStateGeneration: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        });
      }
      const spamCounts = await store.countFreeTierResources({
        workspaceId: "ws_draft_spam",
        ownerAccountId: "tsub_draft_spam",
      });
      expect(spamCounts.capsules, label).toBe(0);
      expect(spamCounts.untouchedDraftCapsules, label).toBe(draftCap);
      await expect(
        enforceFreeTierResourceQuota(
          store,
          "capsules",
          { workspaceId: "ws_draft_spam", ownerAccountId: "tsub_draft_spam" },
          { maxCapsules: 2 },
        ),
      ).rejects.toMatchObject({ quotaCode: "free_quota_capsules_exceeded" });
    }

    // 2. [P0-1] User-initiated createCapsuleDriftCheck is blocked by maxPerDay,
    //    whereas scheduled createCapsuleDriftCheck(..., { scheduled: true }) bypasses maxPerDay!
    const { seedCapsuleModel, seedProviderConnections } = await import(
      "../../../helpers/deploy-control/model_fixture.ts"
    );
    const driftStore = new InMemoryOpenTofuControlStore();
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        [RUN_QUOTA_MAX_CONCURRENT_ENV]: "2",
        [RUN_QUOTA_MAX_PER_DAY_ENV]: "1",
        [RUN_QUOTA_MAX_PER_MONTH_ENV]: "1",
      },
      opentofuControlStore: driftStore,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
    });
    const ws = await coreService.operations.workspaces.createWorkspace({
      handle: "drift-quota-user",
      displayName: "Drift Quota User",
      type: "personal",
      ownerUserId: "tsub_drift_quota",
      accountId: "tsub_drift_quota",
    });
    const seeded = await seedCapsuleModel(driftStore, {
      workspaceId: ws.id,
      capsuleId: "cap_dq",
      environment: "production",
      requiredProviders: [],
    });
    await seedProviderConnections(driftStore, seeded.capsule, {
      requiredProviders: [],
    });
    // Attach a cached compatibility report matching a real deployed active Capsule
    // so createCapsuleDriftCheck hits RunEngine.createPlanRun quota enforcement directly.
    await driftStore.putCapsuleCompatibilityReport({
      id: "ccr_dq_cached",
      workspaceId: ws.id,
      sourceId: seeded.source.id,
      sourceSnapshotId: seeded.snapshot.id,
      capsuleId: seeded.capsule.id,
      modulePath: seeded.source.defaultPath,
      level: "ready",
      findings: [],
      providerPackages: [],
      rootProviderRequirements: [],
      resources: [],
      dataSources: [],
      provisioners: [],
      requiredProviders: [],
      requiredConnections: [],
      checkedAt: "2026-12-01T00:00:00.000Z",
    } as never);
    await driftStore.putCapsule({
      ...seeded.capsule,
      compatibilityReportId: "ccr_dq_cached",
      compatibilityStatus: "ready",
    });
    // Exhaust daily quota (1/1) with a completed user run.
    await driftStore.putSourceSyncRun({
      id: "run_burn_daily",
      workspaceId: ws.id,
      sourceId: seeded.source.id,
      kind: "source_sync",
      intent: "manual_plan",
      status: "succeeded",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as SourceSyncRun);
    // User-initiated drift-check MUST be blocked by maxPerDay (1/1)!
    await expect(
      coreService.operations.createCapsuleDriftCheck("cap_dq", {
        actor: "tsub_drift_quota",
      }),
    ).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });
    // Scheduled drift-check (even acting for the human owner!) bypasses maxPerDay AND does not increment rolling counts!
    const scheduledDrift = await coreService.operations.createCapsuleDriftCheck(
      "cap_dq",
      { actor: "tsub_drift_quota", scheduled: true },
    );
    expect(scheduledDrift.planRun.driftCheck).toBe(true);
    const countsAfterScheduledDrift =
      await driftStore.countWorkspaceRunQuotaUsage(ws.id, {
        daySinceMs: Date.now() - 24 * 60 * 60 * 1000,
        monthSinceMs: Date.now() - 30 * 24 * 60 * 60 * 1000,
      });
    expect(countsAfterScheduledDrift).toEqual({
      active: 1,
      lastDay: 1,
      lastMonth: 1,
    });
  });

  test("[P0-1 Apply Promotion Guard] createApplyRun re-enforces maxCapsules when promoting untouched drafts across InMemory and D1 without blocking retries or draft-cap-full first apply", async () => {
    const { OpenTofuController } = await import(
      "../../../../core/domains/deploy-control/mod.ts"
    );
    const { stableJsonDigest } = await import(
      "../../../../core/shared/runtime/digest.ts"
    );
    const { planRunExecutionInputsDigestMaterial } = await import(
      "../../../../core/domains/deploy-control/store.ts"
    );
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const createdAtIso = "2026-12-01T00:00:00.000Z";
    const draftLimit = freeTierUntouchedDraftCapsuleCap(1); // Math.max(10, 1 * 3) === 10
    expect(draftLimit).toBe(10);

    const db = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(db);
    const d1Store = createCloudflareD1OpenTofuControlStore(db);
    const memStore = new InMemoryOpenTofuControlStore();

    for (const [label, store] of [
      ["memory", memStore],
      ["d1", d1Store],
    ] as const) {
      await store.putWorkspace({
        id: "ws_apply_cap",
        handle: "apply-cap",
        displayName: "Apply Cap",
        type: "personal",
        ownerUserId: "tsub_apply_cap",
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
      });
      await store.putProject({
        id: "proj_apply_cap",
        workspaceId: "ws_apply_cap",
        name: "P",
        slug: "p",
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
      });
      await store.putSource({
        id: "src_apply_cap",
        workspaceId: "ws_apply_cap",
        name: "Repo",
        url: "https://github.com/example/apply-cap.git",
        defaultRef: "main",
        defaultPath: ".",
        autoSync: false,
        status: "active",
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
      });
      await store.putSourceSnapshot({
        id: "snap_apply_cap",
        origin: "git",
        workspaceId: "ws_apply_cap",
        sourceId: "src_apply_cap",
        url: "https://github.com/example/apply-cap.git",
        ref: "main",
        resolvedCommit: "a".repeat(40),
        path: ".",
        archiveRef: "sources/ws_apply_cap/src_apply_cap/snap_apply_cap.tar.zst",
        archiveDigest: `sha256:${"a".repeat(64)}`,
        archiveSizeBytes: 128,
        fetchedByRunId: "ssr_apply_cap",
        fetchedAt: createdAtIso,
      });
      await store.putInstallConfig({
        id: "ic_apply_cap",
        workspaceId: "ws_apply_cap",
        name: "IC",
        source: {
          kind: "git",
          sourceId: "src_apply_cap",
          url: "https://github.com/example/apply-cap.git",
          ref: "main",
          path: ".",
        },
        variables: {},
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
      } as never);

      // Fill untouched drafts all the way up to `draftLimit` (10/10) while `counts.capsules === 0`.
      for (let i = 0; i < draftLimit; i++) {
        await store.putCapsule({
          id: `cap_draft_${i}`,
          workspaceId: "ws_apply_cap",
          projectId: "proj_apply_cap",
          sourceId: "src_apply_cap",
          installConfigId: "ic_apply_cap",
          name: `Draft ${i}`,
          slug: `draft-${i}`,
          environment: "production",
          status: "pending",
          currentStateGeneration: 0,
          createdAt: createdAtIso,
          updatedAt: createdAtIso,
        });
      }

      const wsAuth = {
        workspaceId: "ws_apply_cap",
        managementState: "active" as const,
        managementEpoch: 1,
      };
      const seedSucceededCreatePlan = async (
        planId: string,
        capsuleId: string,
      ): Promise<PlanRun> => {
        const inputs = { planRunId: planId, variables: {} };
        const variablesDigest = await stableJsonDigest(inputs.variables);
        const executionInputsDigest = await stableJsonDigest(
          planRunExecutionInputsDigestMaterial(inputs),
        );
        const planRun = {
          id: planId,
          workspaceId: "ws_apply_cap",
          createdBy: "tsub_apply_cap",
          capsuleId,
          capsuleCurrentStateVersionId: null,
          capsuleExecutionAuthorityEpoch: 1,
          capsuleContext: {
            workspaceId: "ws_apply_cap",
            capsuleId,
            environment: "production",
          },
          operation: "create",
          status: "succeeded",
          source: {
            kind: "git",
            url: "https://github.com/example/apply-cap.git",
            ref: "main",
            path: ".",
          },
          sourceDigest: `sha256:${"1".repeat(64)}`,
          variablesDigest,
          executionInputsDigest,
          runnerProfileId: "opentofu-default",
          requiredProviders: [],
          sourceSnapshotId: "snap_apply_cap",
          baseStateGeneration: 0,
          planDigest: `sha256:${"4".repeat(64)}`,
          planArtifact: {
            kind: "runner-local",
            ref: `runner-local://runs/${planId}/tfplan`,
            digest: `sha256:${"5".repeat(64)}`,
            contentType: "application/vnd.opentofu.plan",
          },
          providerLockDigest: `sha256:${"6".repeat(64)}`,
          policy: { status: "passed", checkedAt: nowMs, reasons: [] },
          policyDecisionDigest: `sha256:${"3".repeat(64)}`,
          auditEvents: [],
          createdAt: nowMs - 10_000,
          updatedAt: nowMs - 10_000,
          finishedAt: nowMs - 5_000,
        } as unknown as PlanRun;
        await store.preparePlanRun({
          run: planRun,
          inputs,
          expectedWorkspaceManagementAuthority: wsAuth,
        });
        return planRun;
      };

      const plan0 = await seedSucceededCreatePlan("plan_draft_0", "cap_draft_0");
      const plan0Retry = await seedSucceededCreatePlan(
        "plan_draft_0_retry",
        "cap_draft_0",
      );
      const plan1 = await seedSucceededCreatePlan("plan_draft_1", "cap_draft_1");

      let idSeq = 0;
      const controller = new OpenTofuController({
        store,
        artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
        now: () => nowMs,
        newId: (prefix) => `${prefix}_${label}_${++idSeq}`,
        runQuota: { maxCapsules: 1 },
        enqueueRun: async () => {},
      });

      // Confirm starting state: 0 applied/attempted apps, 10/10 untouched drafts.
      expect(
        await store.countFreeTierResources({
          workspaceId: "ws_apply_cap",
          ownerAccountId: "tsub_apply_cap",
        }),
        label,
      ).toMatchObject({ capsules: 0, untouchedDraftCapsules: draftLimit });

      // 1. Applying Draft #0 succeeds EVEN THOUGH untouchedDraftCapsules === draftLimit (10/10)!
      const apply0 = await controller.createApplyRun({
        planRunId: plan0.id,
        expected: applyExpectedGuardFromPlanRun(plan0),
      });
      expect(apply0.applyRun.status, label).toBe("queued");
      expect(
        await store.countFreeTierResources({
          workspaceId: "ws_apply_cap",
          ownerAccountId: "tsub_apply_cap",
        }),
        label,
      ).toMatchObject({ capsules: 1, untouchedDraftCapsules: draftLimit - 1 });

      // 2. Attempting to promote Draft #1 while maxCapsules (1/1) is full MUST be rejected!
      await expect(
        controller.createApplyRun({
          planRunId: plan1.id,
          expected: applyExpectedGuardFromPlanRun(plan1),
        }),
        label,
      ).rejects.toMatchObject({ quotaCode: "free_quota_capsules_exceeded" });

      // 3. If Draft #0's Apply fails (leaving Draft #0 pending with no state, but already
      //    having a prior ApplyRun), retrying createApplyRun on Draft #0 STILL SUCCEEDS!
      await store.putApplyRun({
        ...apply0.applyRun,
        status: "failed",
        finishedAt: nowMs,
        updatedAt: nowMs,
      });
      const apply0Retry = await controller.createApplyRun({
        planRunId: plan0Retry.id,
        expected: applyExpectedGuardFromPlanRun(plan0Retry),
      });
      expect(apply0Retry.applyRun.status, label).toBe("queued");

      // And Draft #1 is STILL blocked by maxCapsules (1/1)!
      await expect(
        controller.createApplyRun({
          planRunId: plan1.id,
          expected: applyExpectedGuardFromPlanRun(plan1),
        }),
        label,
      ).rejects.toMatchObject({ quotaCode: "free_quota_capsules_exceeded" });
    }
  });
});
