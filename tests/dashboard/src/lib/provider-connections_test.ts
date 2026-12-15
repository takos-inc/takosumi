import { describe, expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract";
import {
  isProviderConnectionCandidate,
  providerConnectionAllowedByInstallPolicy,
  providerConnectionDisplayName,
} from "../../../../dashboard/src/lib/provider-connections.ts";
import { providerResolutionRows } from "../../../../dashboard/src/lib/run-provider-connections.ts";
import type { Run } from "../../../../dashboard/src/lib/control-api.ts";

const NOW = "2026-08-02T00:00:00.000Z";

function connection(
  overrides: Partial<ProviderConnection> = {},
): ProviderConnection {
  return {
    id: "connection_1",
    provider: "registry.opentofu.org/example/provider",
    providerSource: "registry.opentofu.org/example/provider",
    scope: "workspace",
    status: "verified",
    materialization: "provider",
    envNames: ["EXAMPLE_TOKEN"],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("dashboard ProviderConnection candidates", () => {
  test("keeps verified Workspace connections available", () => {
    expect(isProviderConnectionCandidate(connection())).toBe(true);
    expect(
      isProviderConnectionCandidate(
        connection({ status: "pending" }),
      ),
    ).toBe(false);
  });

  test("accepts only verified operator capacity with the exact run recipe", () => {
    const runIssued = {
      scope: "operator" as const,
      credentialRecipe: {
        id: "operator-run",
        authMode: "capsule-run",
        preRunAction: "operator.run.v1",
        runIssuance: {
          context: "capsule-run.v1" as const,
          operatorConnection: "workspace-bindable" as const,
          storedMaterial: "none" as const,
          audience: "extension.example.v1",
          scopes: ["extension:invoke"],
        },
      },
    };
    expect(
      isProviderConnectionCandidate(
        connection({ ...runIssued, status: "pending" }),
      ),
    ).toBe(false);
    expect(
      isProviderConnectionCandidate(
        connection({ ...runIssued, status: "verified" }),
      ),
    ).toBe(true);
    for (const status of ["revoked", "expired", "error"] as const) {
      expect(
        isProviderConnectionCandidate(connection({ ...runIssued, status })),
      ).toBe(false);
    }
  });

  test("legacy managed fields and Workspace-owned run recipes grant no authority", () => {
    expect(
      isProviderConnectionCandidate(
        connection({
          scope: "operator",
          scopeHints: {
            managedProvider: true,
            managedProviderProfile: "legacy.example.v1",
          },
        }),
      ),
    ).toBe(false);
    expect(
      isProviderConnectionCandidate(
        connection({
          scope: "workspace",
          status: "pending",
          credentialRecipe: {
            id: "operator-run",
            authMode: "capsule-run",
            runIssuance: {
              context: "capsule-run.v1",
              operatorConnection: "workspace-bindable",
              storedMaterial: "none",
              audience: "extension.example.v1",
              scopes: ["extension:invoke"],
            },
          },
        }),
      ),
    ).toBe(false);
  });

  test("keeps the persisted label for a verified run-issued operator connection", () => {
    expect(
      providerConnectionDisplayName(
        connection({
          scope: "operator",
          displayName: "Takoform portable form host",
          credentialRecipe: {
            id: "operator-run",
            authMode: "capsule-run",
            runIssuance: {
              context: "capsule-run.v1",
              operatorConnection: "workspace-bindable",
              storedMaterial: "none",
              audience: "extension.example.v1",
              scopes: ["extension:invoke"],
            },
          },
        }),
      ),
    ).toBe("Takoform portable form host");
  });

  test("keeps Workspace-owned connection display names unchanged", () => {
    expect(
      providerConnectionDisplayName(
        connection({ displayName: "My cloud account" }),
      ),
    ).toBe("My cloud account");
    expect(providerConnectionDisplayName(connection())).toBe("connection_1");
  });

  test("uses the optional fallback instead of raw connection IDs when displayName is blank", () => {
    expect(
      providerConnectionDisplayName(
        connection({ id: "conn_raw_1", displayName: "   " }),
        "Cloudflare",
      ),
    ).toBe("Cloudflare");
    expect(
      providerConnectionDisplayName(
        connection({ id: "conn_raw_2" }),
        "Cloudflare",
      ),
    ).toBe("Cloudflare");
    expect(
      providerConnectionDisplayName(
        connection({ id: "conn_raw_3", displayName: "  Production  " }),
        "Cloudflare",
      ),
    ).toBe("Production");
    expect(
      providerConnectionDisplayName(connection({ id: "conn_raw_4" }), "  "),
    ).toBe("conn_raw_4");
    // Passing providerConnectionDisplayName directly to Array.prototype.map
    // must ignore the numeric index passed as the second callback argument.
    expect(
      [
        connection({ id: "conn_map_0" }),
        connection({ id: "conn_map_1" }),
      ].map(providerConnectionDisplayName),
    ).toEqual(["conn_map_0", "conn_map_1"]);

    const run = {
      providerResolutions: [
        {
          requirement: {
            providerSource: "registry.opentofu.org/cloudflare/cloudflare",
            providerName: "cloudflare",
            modulePath: ".",
            discoveredFrom: "required_providers",
            requiredForPhases: ["plan"],
          },
          status: "resolved_provider_connection",
          connectionId: "conn_blank_name",
          evidence: {
            kind: "provider_connection",
            provider: "registry.opentofu.org/cloudflare/cloudflare",
            connectionId: "conn_blank_name",
            materialization: "provider",
            requiredEnvNames: [],
          },
        },
      ],
    } as unknown as Run;
    const rows = providerResolutionRows(
      run,
      new Map([
        [
          "conn_blank_name",
          connection({
            id: "conn_blank_name",
            provider: "registry.opentofu.org/cloudflare/cloudflare",
            providerSource: "registry.opentofu.org/cloudflare/cloudflare",
            displayName: "",
          }),
        ],
      ]),
    );
    expect(rows[0]?.connectionName).toBe("Cloudflare");
    expect(rows[0]?.connectionName).not.toContain("conn_blank_name");
  });

  test("honors optional connection ID allowlists and forbidden sets", () => {
    const allowed = connection({ id: "conn_allowed" });
    const other = connection({ id: "conn_other" });

    expect(
      providerConnectionAllowedByInstallPolicy(allowed, {
        providerCredentials: { allowedConnectionIds: [allowed.id] },
      }),
    ).toBe(true);
    expect(
      providerConnectionAllowedByInstallPolicy(other, {
        providerCredentials: { allowedConnectionIds: [allowed.id] },
      }),
    ).toBe(false);
    expect(
      providerConnectionAllowedByInstallPolicy(allowed, {
        providerCredentials: { forbiddenConnectionIds: [allowed.id] },
      }),
    ).toBe(false);
    expect(
      providerConnectionAllowedByInstallPolicy(other, {
        providerCredentials: { forbiddenConnectionIds: [allowed.id] },
      }),
    ).toBe(true);
  });

  test("filters connection scope and exact recipe/mode for an InstallConfig", () => {
    const policy = {
      providerCredentials: {
        allowedConnectionScopes: ["workspace" as const],
        allowedCredentialRecipes: [
          { id: "cloudflare", authMode: "api_token" },
        ],
      },
    };
    const workspace = connection({
      id: "connection_workspace",
      credentialRecipe: { id: "cloudflare", authMode: "api_token" },
    });
    expect(providerConnectionAllowedByInstallPolicy(workspace, policy)).toBe(
      true,
    );
    expect(
      providerConnectionAllowedByInstallPolicy(
        connection({
          id: "connection_operator",
          scope: "operator",
          credentialRecipe: { id: "cloudflare", authMode: "api_token" },
        }),
        policy,
      ),
    ).toBe(false);
    expect(
      providerConnectionAllowedByInstallPolicy(
        connection({
          id: "connection_wrong_recipe",
          credentialRecipe: { id: "cloudflare", authMode: "oauth" },
        }),
        policy,
      ),
    ).toBe(false);
  });

  test("requires every credential capability while treating verifier as provenance", () => {
    const requiredCapability = "cloudflare.account-workers-subdomain.v1";
    const effective = {
      providerCredentials: {
        requiredCredentialCapabilities: [
          requiredCapability,
          "other.bar",
          "workspace.foo",
        ],
      },
    };
    const attested = connection({
      id: "connection_attested",
      credentialVerification: {
        kind: "takosumi.credential-verification@v1",
        verifierId: "unrelated-verifier@v1",
        capabilities: [
          requiredCapability,
          "other.bar",
          "workspace.foo",
          "extra",
        ],
      },
    });
    const missing = connection({
      id: "connection_missing",
      credentialVerification: {
        kind: "takosumi.credential-verification@v1",
        verifierId: "unrelated-verifier@v1",
        capabilities: [requiredCapability, "other.bar"],
      },
    });
    const legacy = connection({ id: "connection_legacy" });
    expect(
      providerConnectionAllowedByInstallPolicy(attested, effective),
    ).toBe(true);
    expect(providerConnectionAllowedByInstallPolicy(missing, effective)).toBe(
      false,
    );
    expect(providerConnectionAllowedByInstallPolicy(legacy, effective)).toBe(
      false,
    );
  });
});
