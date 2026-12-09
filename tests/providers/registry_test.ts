import { expect, test } from "bun:test";

import {
  GUIDED_PROVIDER_SETUPS,
  REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  REFERENCE_CREDENTIAL_RECIPE_DRIVERS,
  buildGuidedConnectionRequest,
  credentialRecipeDriverKey,
  guidedProviderSetupForAddress,
  installableCredentialRecipes,
} from "../../providers/registry.ts";
import { createDefaultRunnerProfiles } from "../../core/domains/deploy-control/runner_profiles.ts";

test("every guided provider setup record has a unique id and provider address", () => {
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const p of GUIDED_PROVIDER_SETUPS) {
    expect(ids.has(p.id)).toBe(false);
    ids.add(p.id);
    expect(p.providerAddresses.length).toBeGreaterThan(0);
    for (const a of p.providerAddresses) {
      expect(addresses.has(a)).toBe(false);
      addresses.add(a);
    }
  }
});

test("guided setup lookup requires an exact fully-qualified or namespace/type source", () => {
  expect(
    guidedProviderSetupForAddress("registry.opentofu.org/cloudflare/cloudflare")
      ?.id,
  ).toBe("cloudflare");
  expect(guidedProviderSetupForAddress("cloudflare/cloudflare")?.id).toBe(
    "cloudflare",
  );
  expect(guidedProviderSetupForAddress("cloudflare")).toBeUndefined();
  expect(
    guidedProviderSetupForAddress("registry.example.test/evil/cloudflare"),
  ).toBeUndefined();
  expect(guidedProviderSetupForAddress("evil/cloudflare")).toBeUndefined();
  expect(guidedProviderSetupForAddress("hashicorp/aws")?.id).toBe("aws");
  expect(guidedProviderSetupForAddress("hashicorp/google-beta")?.id).toBe(
    "gcp",
  );
  expect(guidedProviderSetupForAddress("hetznercloud/hcloud")?.id).toBe(
    "hcloud",
  );
  expect(guidedProviderSetupForAddress("vultr/vultr")?.id).toBe("vultr");
  expect(guidedProviderSetupForAddress("scaleway/scaleway")?.id).toBe(
    "scaleway",
  );
  expect(
    guidedProviderSetupForAddress("terraform-provider-openstack/openstack")?.id,
  ).toBe("openstack");
  expect(guidedProviderSetupForAddress("nonexistent/provider")).toBeUndefined();
});

test("guided setup metadata does not ship operator-account hosting redirects", () => {
  expect(GUIDED_PROVIDER_SETUPS.some((p) => "hosting" in p)).toBe(false);
});

test("guided setup metadata does not select runner profiles", () => {
  for (const provider of GUIDED_PROVIDER_SETUPS) {
    expect("runnerProfileId" in provider).toBe(false);
    expect("network" in provider).toBe(false);
  }
  expect(createDefaultRunnerProfiles(1)).toHaveLength(1);
  expect(createDefaultRunnerProfiles(1)[0]?.allowedProviders).toEqual(["*"]);
});

test("reference composition advertises pre-run modes only with a mint driver", () => {
  for (const recipe of REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes) {
    for (const [authMode, mode] of Object.entries(recipe.authModes)) {
      if (!mode.preRun) continue;
      expect(
        typeof REFERENCE_CREDENTIAL_RECIPE_DRIVERS[
          credentialRecipeDriverKey({ id: recipe.id, authMode })
        ]?.mint,
        `${recipe.id}/${authMode}`,
      ).toBe("function");
    }
  }

  const aws = REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
    (recipe) => recipe.id === "aws",
  );
  const google = REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
    (recipe) => recipe.id === "google",
  );
  expect(aws?.authModes.assume_role).toBeDefined();
  expect(google?.authModes.impersonation).toBeUndefined();
  expect(google?.authModes.oauth).toBeDefined();
  expect(google?.authModes.service_account_file).toBeDefined();
  expect(
    REFERENCE_CREDENTIAL_RECIPE_DRIVERS[
      credentialRecipeDriverKey({
        id: "google",
        authMode: "service_account_file",
      })
    ],
  ).toBeUndefined();
  expect(
    REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRequiredProviderSources,
  ).toEqual([
    "registry.opentofu.org/cloudflare/cloudflare",
    "registry.opentofu.org/takos-inc/edge",
    "registry.terraform.io/takos-inc/edge",
    "registry.opentofu.org/takos-inc/takoform",
    "registry.terraform.io/takos-inc/takoform",
  ]);
});

test("reference host marks takos-inc/edge and takos-inc/takoform credential-required while keeping hashicorp/random credential-free", async () => {
  const { applyCredentialRequiredProviderSources } = await import(
    "../../deploy/platform/host_install_config_composition.ts"
  );
  const { StaticHclCapsuleCompatibilityAnalyzer } = await import(
    "../../core/domains/sources/capsule_compatibility.ts"
  );
  const { attemptInputFacts } = await import(
    "../../accounts/service/src/control/install-attempt-facts.ts"
  );

  const [defaultConfig] = applyCredentialRequiredProviderSources(
    [],
    REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRequiredProviderSources,
  );
  expect(defaultConfig).toBeDefined();

  const analyzer = new StaticHclCapsuleCompatibilityAnalyzer();
  const analysis = await analyzer.analyze({
    sourceId: "src_edge_starter",
    sourceSnapshot: {
      id: "snap_edge_starter",
      origin: "git",
      workspaceId: "ws_edge_starter",
      sourceId: "src_edge_starter",
      url: "https://github.com/example/edge-starter.git",
      ref: "main",
      resolvedCommit: "a".repeat(40),
      path: ".",
      archiveRef: "r2://archive/edge-starter.tar.gz",
      archiveDigest: `sha256:${"b".repeat(64)}`,
      archiveSizeBytes: 128,
      fetchedByRunId: "run_sync_edge_starter",
      fetchedAt: "2026-12-09T00:00:00.000Z",
    },
    policy: defaultConfig!.policy,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    edge = {
      source  = "takos-inc/edge"
      version = "~> 1.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "edge" {}

resource "random_id" "suffix" {
  byte_length = 4
}

resource "edge_worker" "app" {
  name = "starter-\${random_id.suffix.hex}"
}
`,
      },
    ],
  });

  const edgeReq = analysis.rootProviderRequirements.find(
    (req) => req.source === "registry.opentofu.org/takos-inc/edge",
  );
  const randomReq = analysis.rootProviderRequirements.find(
    (req) => req.source === "registry.opentofu.org/hashicorp/random",
  );
  expect(edgeReq?.credentialRequired).toBe(true);
  expect(randomReq?.credentialRequired).toBeUndefined();

  const facts = attemptInputFacts({
    modulePath: ".",
    repositoryManifest: false,
    installConfig: defaultConfig!,
    baseConfig: defaultConfig!,
    report: {
      id: "caprep_edge_starter",
      sourceId: "src_edge_starter",
      sourceSnapshotId: "snap_edge_starter",
      modulePath: ".",
      level: analysis.level,
      findings: analysis.findings,
      providerPackages: analysis.providerPackages,
      rootProviderRequirements: analysis.rootProviderRequirements,
      resources: analysis.resources,
      dataSources: analysis.dataSources,
      provisioners: analysis.provisioners,
      rootModuleVariables: analysis.rootModuleVariables,
      rootModuleVariableDeclarations: analysis.rootModuleVariableDeclarations,
      rootModuleOutputs: analysis.rootModuleOutputs,
      createdAt: "2026-12-09T00:00:00.000Z",
    },
  });
  expect(facts.ok).toBe(true);
  if (!facts.ok) return;
  expect(facts.facts.requirements).toEqual([
    {
      provider: "registry.opentofu.org/takos-inc/edge",
      moduleLocalName: "edge",
    },
  ]);

  // Also verify explicit registry.terraform.io/takos-inc/edge and takos-inc/takoform
  const terraformSourceAnalysis = await analyzer.analyze({
    sourceId: "src_tf_edge",
    sourceSnapshot: {
      id: "snap_tf_edge",
      origin: "git",
      workspaceId: "ws_edge_starter",
      sourceId: "src_tf_edge",
      url: "https://github.com/example/tf-edge.git",
      ref: "main",
      resolvedCommit: "c".repeat(40),
      path: ".",
      archiveRef: "r2://archive/tf-edge.tar.gz",
      archiveDigest: `sha256:${"d".repeat(64)}`,
      archiveSizeBytes: 128,
      fetchedByRunId: "run_sync_tf_edge",
      fetchedAt: "2026-12-09T00:00:00.000Z",
    },
    policy: defaultConfig!.policy,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    edge = {
      source  = "registry.terraform.io/takos-inc/edge"
      version = "~> 1.0"
    }
    takoform = {
      source  = "takos-inc/takoform"
      version = "~> 1.0"
    }
  }
}

provider "edge" {}
provider "takoform" {}
`,
      },
    ],
  });
  expect(
    terraformSourceAnalysis.rootProviderRequirements.map((req) => ({
      source: req.source,
      credentialRequired: req.credentialRequired,
    })),
  ).toEqual([
    {
      source: "registry.opentofu.org/takos-inc/takoform",
      credentialRequired: true,
    },
    {
      source: "registry.terraform.io/takos-inc/edge",
      credentialRequired: true,
    },
  ]);
});

test("pre-run filtering is structural and does not encode provider ids", () => {
  const installed = installableCredentialRecipes(
    [
      {
        id: "operator-defined",
        displayName: "Operator-defined",
        terraformSource: "*",
        authModes: {
          static: { env: { TOKEN: { from: "secret" } } },
          implemented_exchange: {
            preRun: { type: "opaque_exchange" },
          },
          missing_exchange: {
            preRun: { type: "another_opaque_exchange" },
          },
        },
      },
    ],
    {
      [credentialRecipeDriverKey({
        id: "operator-defined",
        authMode: "implemented_exchange",
      })]: {
        evidenceIssuer: "operator_defined",
        async mint(input) {
          return {
            env: input.values,
            evidence: input.staticEvidence(),
          };
        },
      },
    },
  );

  expect(Object.keys(installed[0]?.authModes ?? {})).toEqual([
    "static",
    "implemented_exchange",
  ]);
});

test("unimplemented pre-run guided setup is not installed", () => {
  expect(() =>
    buildGuidedConnectionRequest("google-impersonation", {
      workspaceId: "workspace_1",
      values: {},
    }),
  ).toThrow("guided connection setup google-impersonation is not installed");
});
