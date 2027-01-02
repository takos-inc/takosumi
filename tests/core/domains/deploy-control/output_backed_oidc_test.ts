import { describe, expect, test } from "bun:test";
import { parseRepositoryManifestText } from "takosumi-contract/repository-manifest";
import { compileRepositoryInstallUx } from "../../../../core/domains/capsules/repository_install_ux_compiler.ts";
import {
  applyExpectedGuardFromPlanRun,
  OpenTofuController,
  type OpenTofuApplyJob,
  type OpenTofuDestroyJob,
  type OpenTofuPlanJob,
  type OpenTofuRunner,
} from "../../../../core/domains/deploy-control/mod.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { derivePairwiseSubject } from "../../../../accounts/service/src/subject.ts";
import { createTakosumiAccountsOidcModuleVariableMaterializer } from "../../../../deploy/platform/accounts_oidc_module_variable_materializer.ts";
import { deriveCapsulePublicOidcClientIdentity } from "../../../../deploy/shared/runtime-composition/accounts_oidc_client_registration.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import type { OpenTofuOutputEnvelope } from "@takosumi/internal/deploy-control-api";
import {
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fixtureExecutionEvidence,
  seedCapsuleModel,
} from "../../../helpers/deploy-control/model_fixture.ts";

const PLAN_DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const LOCK_DIGEST =
  "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const STATE_DIGEST =
  "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const PAIRWISE_SECRET = "output-backed-oidc-test-pairwise-secret-32-bytes!";
const ISSUER = "https://app.takosumi.test";
const PRODUCT_ORIGIN = "https://product.takosumi.test";

describe("Output-backed identity.oidc (originOutput) lifecycle", () => {
  test("compiles v2.6 originOutput manifest without requiring http.endpoint", () => {
    const manifestRaw = JSON.stringify({
      apiVersion: "takosumi.com/v2.6",
      kind: "Repository",
      install: {
        modules: {
          ".": {
            inputs: [],
            requires: [
              {
                kind: "identity.oidc",
                callbackPath: "/api/auth/callback/takos",
                scopes: ["openid", "profile", "email"],
                originOutput: "launch_url",
                deliver: {
                  variables: {
                    issuerUrl: "takosumi_accounts_issuer_url",
                    clientId: "takosumi_accounts_client_id",
                    ownerSubject: "takosumi_accounts_owner_sub",
                  },
                },
              },
            ],
          },
        },
      },
    });
    const parsed = parseRepositoryManifestText(manifestRaw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const compiled = compileRepositoryInstallUx({
      document: parsed.document,
      sourceSnapshotId: "snap_compile_1",
      modulePath: ".",
      capsuleName: "yurucommu-free",
      workspaceId: "ws_compile_1",
      compatibilityReport: {
        id: "cr_compile_1",
        workspaceId: "ws_compile_1",
        sourceId: "src_compile_1",
        sourceSnapshotId: "snap_compile_1",
        modulePath: ".",
        level: "compatible",
        providers: [],
        resources: [],
        diagnostics: [],
        rootModuleVariableDeclarations: [
          { name: "takosumi_accounts_issuer_url", type: "string", hasDefault: false },
          { name: "takosumi_accounts_client_id", type: "string", hasDefault: false },
          { name: "takosumi_accounts_owner_sub", type: "string", hasDefault: false },
        ],
        createdAt: "2026-12-08T18:00:00.000Z",
      },
      policy: {
        allowedRequirementKinds: ["identity.oidc"],
        allowedOidcScopes: ["openid", "profile", "email"],
        allowedInterfacePermissions: [],
      },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(compiled.compiled.installExperience.projections).toEqual([
      {
        kind: "oidc_client",
        variables: {
          issuerUrl: "takosumi_accounts_issuer_url",
          clientId: "takosumi_accounts_client_id",
          ownerSubject: "takosumi_accounts_owner_sub",
        },
        callbackPath: "/api/auth/callback/takos",
        originOutput: "launch_url",
        scopes: ["openid", "profile", "email"],
      },
    ]);
    expect(compiled.compiled.installExperience.repositoryInstallUx).toEqual({
      status: "accepted",
      apiVersion: "takosumi.com/v2.6",
    });
  });

  for (const separateIssuer of [false, true]) test("separate issuer=" + separateIssuer + " Plan -> Apply (registers redirectUri from launch_url) -> Update Apply (rotates redirectUri) -> Destroy (revokes client)", async () => {
    const store = new InMemoryOpenTofuControlStore();
    const accountsStore = new InMemoryAccountsStore();
    const variables = {
      ...(separateIssuer ? { accountsUrl: "takosumi_accounts_url" } : {}),
      issuerUrl: "takosumi_accounts_issuer_url",
      clientId: "takosumi_accounts_client_id",
      ownerSubject: "takosumi_accounts_owner_sub",
    };
    const manifestDocument = {
      apiVersion: "takosumi.com/v2.6" as const,
      kind: "Repository" as const,
      install: {
        modules: {
          ".": {
            inputs: [],
            requires: [
              {
                kind: "identity.oidc" as const,
                callbackPath: "/api/auth/callback/takos",
                scopes: ["openid", "profile", "email"],
                originOutput: "launch_url",
                deliver: { variables },
              },
            ],
          },
        },
      },
    };
    const manifestDigest = await stableJsonDigest(manifestDocument);

    const seeded = await seedCapsuleModel(store, {
      workspaceId: "ws_oidc_out_1",
      capsuleId: "cap_oidc_out_1",
      environment: "production",
      name: "yurucommu-free",
      installConfig: {
        workspaceId: "ws_oidc_out_1",
        internal: {
          reason: "per_install_overrides",
          sourceSnapshotId: "snap_fixture",
          repositoryInstallUxDigest: manifestDigest,
        },
        variableMapping: {},
        outputAllowlist: {
          launch_url: { from: "launch_url", type: "url" },
        },
        installExperience: {
          projections: [
            {
              kind: "oidc_client",
              variables,
              callbackPath: "/api/auth/callback/takos",
              originOutput: "launch_url",
              scopes: ["openid", "profile", "email"],
            },
          ],
          repositoryInstallUx: {
            status: "accepted",
            apiVersion: "takosumi.com/v2.6",
          },
        },
        policy: {
          repositoryInstallUx: {
            allowedRequirementKinds: ["identity.oidc"],
            allowedInterfacePermissions: [],
            allowedOidcScopes: ["openid", "profile", "email"],
          },
        },
      },
    });
    await store.putSourceSnapshot({
      ...seeded.snapshot,
      repositoryManifest: {
        status: "present",
        digest: manifestDigest,
        document: manifestDocument,
      },
    });
    await store.putCapsule({
      ...seeded.capsule,
      installingPrincipalId: "tsub_owner_yuru",
    });

    let currentOutputs: OpenTofuOutputEnvelope = {
      launch_url: {
        sensitive: false,
        value: "https://v1-abc.apps.takoserver.com",
      },
    };
    const planJobs: OpenTofuPlanJob[] = [];
    const applyJobs: OpenTofuApplyJob[] = [];
    const destroyJobs: OpenTofuDestroyJob[] = [];

    const runner: OpenTofuRunner = {
      plan: async (job) => {
        planJobs.push(job);
        return {
          planDigest: PLAN_DIGEST,
          planArtifact: {
            kind: "runner-local",
            ref: "runner-local://plan/tfplan",
            digest: PLAN_DIGEST,
            contentType: "application/vnd.opentofu.plan",
          },
          providerLockDigest: LOCK_DIGEST,
          requiredProviders: [],
          providerInstallation: [],
        };
      },
      apply: async (job) => {
        applyJobs.push(job);
        return {
          outputs: currentOutputs,
          stateDigest: STATE_DIGEST,
          providerInstallation: [],
          rawOutputRef: job.rawOutputRef,
          executionEvidence: fixtureExecutionEvidence(job, "apply"),
        };
      },
      destroy: async (job) => {
        destroyJobs.push(job);
        return {
          stateDigest: STATE_DIGEST,
          providerInstallation: [],
          executionEvidence: fixtureExecutionEvidence(job, "destroy"),
        };
      },
    };

    if (separateIssuer) {
      const capsule = (await store.getCapsule(seeded.capsule.id))!;
      const installConfig = (await store.getInstallConfig(capsule.installConfigId))!;
      for (const port of [undefined, { async ownerSubject() { return "tsub_bad"; } }]) {
        const unavailable = createTakosumiAccountsOidcModuleVariableMaterializer({
          control: store, accounts: accountsStore, issuer: ISSUER,
          pairwiseSubjectSecret: PAIRWISE_SECRET, ownerSubjectAuthority: { port },
        });
        await expect(unavailable.materialize({
          phase: "plan", capsule, installConfig, resolvedProviderBindings: [], variables: {},
        })).rejects.toThrow(/issuer/u);
        expect(await accountsStore.findOidcClientForCapsule(capsule.id)).toBeUndefined();
      }
    }
    const issuerKey = separateIssuer ? "test-authority-for-dedicated-capsule-identity" : PAIRWISE_SECRET;
    const materializerFor = (accountsUrl?: string) => createTakosumiAccountsOidcModuleVariableMaterializer({
      ...(accountsUrl ? { accountsUrl } : {}),
      ...(separateIssuer ? { ownerSubjectAuthority: { port: {
        async ownerSubject(input) {
          expect(input.issuer).toBe(ISSUER);
          expect(input.installingPrincipalId).toBe("tsub_owner_yuru");
          expect(Object.keys(input).sort()).toEqual(["capsuleId", "capsuleName", "clientId", "installingPrincipalId", "issuer"]);
          return derivePairwiseSubject({
            secret: issuerKey,
            takosumiSubject: "tsub_owner_yuru",
            clientId: input.capsuleName + ":" + input.capsuleId + ":" + input.clientId,
          });
        },
      } } } : {}),
      control: {
        getCapsule: (id) => store.getCapsule(id),
        getInstallConfig: (id) => store.getInstallConfig(id),
      },
      accounts: accountsStore,
      issuer: ISSUER,
      pairwiseSubjectSecret: PAIRWISE_SECRET,
      clock: () => new Date("2026-12-08T18:00:00.000Z"),
    });
    // A Takosumi whose API and issuer have separate origins starts to tell
    // the apps so. A Plan can be made before that and applied after it.
    const before = materializerFor();
    const after = separateIssuer ? materializerFor(PRODUCT_ORIGIN) : before;
    let materializer = before;

    let nextId = 1;
    let clockMs = Date.parse("2026-12-08T18:00:00.000Z");
    const controller = new OpenTofuController({
      store,
      runner,
      artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
      executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
      moduleVariableMaterializer: {
        materialize: (input) => materializer.materialize(input),
        syncAfterApply: (input) => materializer.syncAfterApply!(input),
        retire: (input) => materializer.retire!(input),
      },
      now: () => clockMs++,
      newId: (prefix) => `${prefix}_${String(nextId++).padStart(4, "0")}`,
    });

    // 1. Plan injects deterministic issuerUrl, clientId, ownerSubject with NO AccountsStore write yet.
    const { planRun: plan1 } = await controller.createCapsulePlan(seeded.capsule.id);
    expect(plan1.status).toBe("succeeded");
    expect(planJobs).toHaveLength(1);
    const plannedVars = planJobs[0]!.variables ?? {};
    expect(plannedVars.takosumi_accounts_issuer_url).toBe(ISSUER);
    const clientId = String(plannedVars.takosumi_accounts_client_id);
    const ownerSubject = String(plannedVars.takosumi_accounts_owner_sub);
    expect(clientId).toMatch(/^tko_/u);
    expect(ownerSubject).toBe(
      await derivePairwiseSubject({
        secret: issuerKey,
        takosumiSubject: "tsub_owner_yuru",
        clientId: `yurucommu-free:${seeded.capsule.id}:${clientId}`,
      }),
    );
    expect(await accountsStore.findOidcClientForCapsule(seeded.capsule.id)).toBeUndefined();
    expect(plannedVars.takosumi_accounts_url).toBe(separateIssuer ? ISSUER : undefined);
    materializer = after;

    // 2. Apply commits `launch_url` and immediately registers OIDC client with exact redirectUri.
    const { applyRun: apply1 } = await controller.createApplyRun({
      planRunId: plan1.id,
      expected: applyExpectedGuardFromPlanRun(plan1),
    });
    expect(apply1.status).toBe("succeeded");
    expect(applyJobs).toHaveLength(1);
    const registered1 = await accountsStore.findOidcClientForCapsule(seeded.capsule.id);
    expect(registered1).toBeDefined();
    expect(registered1!.clientId).toBe(clientId);
    expect(registered1!.capsuleId).toBe(seeded.capsule.id);
    expect(registered1!.issuerUrl).toBe(ISSUER);
    expect(registered1!.namespacePath).toBe("identity.oidc");
    expect(registered1!.subjectMode).toBe("pairwise");
    expect(registered1!.tokenEndpointAuthMethod).toBe("none");
    expect(registered1!.allowedScopes).toEqual(["openid", "profile", "email"]);
    expect(registered1!.redirectUris).toEqual([
      "https://v1-abc.apps.takoserver.com/api/auth/callback/takos",
    ]);

    // 3. Second Apply with updated `launch_url` (with trailing slash) atomically updates redirectUris.
    currentOutputs = {
      launch_url: {
        sensitive: false,
        value: "https://v2-xyz.apps.takoserver.com/",
      },
    };
    const { planRun: plan2 } = await controller.createCapsulePlan(seeded.capsule.id);
    expect(plan2.status).toBe("succeeded");
    expect(planJobs[1]!.variables?.takosumi_accounts_url)
      .toBe(separateIssuer ? PRODUCT_ORIGIN : undefined);
    const { applyRun: apply2 } = await controller.createApplyRun({
      planRunId: plan2.id,
      expected: applyExpectedGuardFromPlanRun(plan2),
    });
    expect(apply2.status).toBe("succeeded");
    const registered2 = await accountsStore.findOidcClientForCapsule(seeded.capsule.id);
    expect(registered2!.clientId).toBe(clientId);
    expect(registered2!.redirectUris).toEqual([
      "https://v2-xyz.apps.takoserver.com/api/auth/callback/takos",
    ]);

    // 4. Destroy Plan -> Destroy Apply -> retire() revokes clientId in AccountsStore!
    materializer = before;
    const { planRun: destroyPlan } = await controller.createCapsuleDestroyPlan(
      seeded.capsule.id,
    );
    materializer = after;
    expect(destroyPlan.status).toBe("waiting_approval");
    await controller.approveRun(destroyPlan.id, {
      approvedBy: "tsub_owner_yuru",
    });
    const { applyRun: destroyApply } = await controller.createApplyRun({
      planRunId: destroyPlan.id,
      expected: applyExpectedGuardFromPlanRun(destroyPlan),
    });
    expect(destroyApply.status).toBe("succeeded");
    expect(destroyJobs).toHaveLength(1);
    expect(await accountsStore.findOidcClient(clientId)).toBeUndefined();
    expect(
      await accountsStore.findOidcClientForCapsule(seeded.capsule.id),
    ).toBeUndefined();
  });

  test("rejects non-HTTPS or private/loopback originOutput without registering an OIDC client", async () => {
    const store = new InMemoryOpenTofuControlStore();
    const accountsStore = new InMemoryAccountsStore();
    const manifestDocument = {
      apiVersion: "takosumi.com/v2.6" as const,
      kind: "Repository" as const,
      install: {
        modules: {
          ".": {
            inputs: [],
            requires: [
              {
                kind: "identity.oidc" as const,
                callbackPath: "/api/auth/callback/takos",
                scopes: ["openid"],
                originOutput: "launch_url",
                deliver: {
                  variables: {
                    issuerUrl: "takosumi_accounts_issuer_url",
                    clientId: "takosumi_accounts_client_id",
                    ownerSubject: "takosumi_accounts_owner_sub",
                  },
                },
              },
            ],
          },
        },
      },
    };
    const manifestDigest = await stableJsonDigest(manifestDocument);

    const seeded = await seedCapsuleModel(store, {
      workspaceId: "ws_oidc_bad_1",
      capsuleId: "cap_oidc_bad_1",
      environment: "production",
      name: "bad-output-app",
      installConfig: {
        workspaceId: "ws_oidc_bad_1",
        internal: {
          reason: "per_install_overrides",
          sourceSnapshotId: "snap_fixture",
          repositoryInstallUxDigest: manifestDigest,
        },
        variableMapping: {},
        installExperience: {
          projections: [
            {
              kind: "oidc_client",
              variables: {
                issuerUrl: "takosumi_accounts_issuer_url",
                clientId: "takosumi_accounts_client_id",
                ownerSubject: "takosumi_accounts_owner_sub",
              },
              callbackPath: "/api/auth/callback/takos",
              originOutput: "launch_url",
              scopes: ["openid"],
            },
          ],
          repositoryInstallUx: {
            status: "accepted",
            apiVersion: "takosumi.com/v2.6",
          },
        },
        policy: {
          repositoryInstallUx: {
            allowedRequirementKinds: ["identity.oidc"],
            allowedInterfacePermissions: [],
            allowedOidcScopes: ["openid"],
          },
        },
      },
    });
    await store.putSourceSnapshot({
      ...seeded.snapshot,
      repositoryManifest: {
        status: "present",
        digest: manifestDigest,
        document: manifestDocument,
      },
    });
    await store.putCapsule({
      ...seeded.capsule,
      installingPrincipalId: "tsub_owner_bad",
      status: "active",
    });

    const materializer = createTakosumiAccountsOidcModuleVariableMaterializer({
      control: {
        getCapsule: (id) => store.getCapsule(id),
        getInstallConfig: (id) => store.getInstallConfig(id),
      },
      accounts: accountsStore,
      issuer: ISSUER,
      pairwiseSubjectSecret: PAIRWISE_SECRET,
      clock: () => new Date("2026-12-08T18:00:00.000Z"),
    });

    const capsule = (await store.getCapsule(seeded.capsule.id))!;
    const installConfig = (await store.getInstallConfig(capsule.installConfigId))!;
    const planned = await materializer.materialize({
      phase: "plan",
      capsuleExecutionAuthorityEpoch: 1,
      capsule,
      installConfig,
      resolvedProviderBindings: [],
      variables: {},
    });
    expect(planned).toBeDefined();

    for (const badOrigin of [
      "http://v1-abc.apps.takoserver.com",
      "https://127.0.0.1",
      "https://localhost",
      "https://intranet",
      "https://user:pass@v1-abc.apps.takoserver.com",
      "https://v1-abc.apps.takoserver.com/extra/path",
    ]) {
      await expect(
        materializer.syncAfterApply!({
          expectedDigest: planned!.digest,
          plannedVariables: planned!.variables,
          capsuleExecutionAuthorityEpoch: 1,
          capsule,
          installConfig,
          resolvedProviderBindings: [],
          variables: {},
          outputs: { launch_url: badOrigin },
        }),
      ).rejects.toThrow();
    }
    expect(
      await accountsStore.findOidcClientForCapsule(seeded.capsule.id),
    ).toBeUndefined();
  });

  test("[P2] rejects backslash or dot-segment callbackPath and redirectUri origin drift", async () => {
    const accountsStore = new InMemoryAccountsStore();
    const manifestDigest = `sha256:${"b".repeat(64)}`;

    for (const badPath of ["/\\evil.example", "/api/../auth/callback", "/./callback"]) {
      const store = new InMemoryOpenTofuControlStore();
      const capsuleId = `cap_bad_cb_${Math.random().toString(36).slice(2, 8)}`;
      const seeded = await seedCapsuleModel(store, {
        workspaceId: "ws_bad_cb",
        capsuleId,
        environment: "production",
        name: "bad-cb-app",
        installConfig: {
          workspaceId: "ws_bad_cb",
          internal: {
            reason: "per_install_overrides",
            sourceSnapshotId: "snap_fixture",
            repositoryInstallUxDigest: manifestDigest,
          },
          variableMapping: {},
          installExperience: {
            projections: [
              {
                kind: "oidc_client",
                variables: {
                  issuerUrl: "takosumi_accounts_issuer_url",
                  clientId: "takosumi_accounts_client_id",
                  ownerSubject: "takosumi_accounts_owner_sub",
                },
                callbackPath: badPath,
                originOutput: "launch_url",
                scopes: ["openid"],
              },
            ],
            repositoryInstallUx: {
              status: "accepted",
              apiVersion: "takosumi.com/v2.6",
            },
          },
          policy: {
            repositoryInstallUx: {
              allowedRequirementKinds: ["identity.oidc"],
              allowedInterfacePermissions: [],
              allowedOidcScopes: ["openid"],
            },
          },
        },
      });
      await store.putCapsule({
        ...seeded.capsule,
        installingPrincipalId: "tsub_owner_bad_cb",
      });
      const materializer = createTakosumiAccountsOidcModuleVariableMaterializer({
        control: {
          getCapsule: (id) => store.getCapsule(id),
          getInstallConfig: (id) => store.getInstallConfig(id),
        },
        accounts: accountsStore,
        issuer: ISSUER,
        pairwiseSubjectSecret: PAIRWISE_SECRET,
      });
      const capsule = (await store.getCapsule(capsuleId))!;
      const installConfig = (await store.getInstallConfig(capsule.installConfigId))!;
      await expect(
        materializer.materialize({
          phase: "plan",
          capsuleExecutionAuthorityEpoch: 1,
          capsule,
          installConfig,
          resolvedProviderBindings: [],
          variables: {},
        }),
      ).rejects.toThrow(/callback path is invalid/i);
    }

    await expect(
      deriveCapsulePublicOidcClientIdentity({
        capsule: { id: "cap_1", name: "app" },
        installingPrincipalId: "tsub_owner_1",
        publicOrigin: "https://v1-abc.apps.takoserver.com",
        callbackPath: "//evil.example/callback",
        clientId: "tko_test",
        pairwiseSubjectSecret: PAIRWISE_SECRET,
      }),
    ).rejects.toThrow(/drifted off public origin/i);
  });
});
