import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  hostInputOrigin,
  savedHostOrigin,
  verifiedInstallHostOrigin,
  hostTargetChanged,
  normalizedHttpsOrigin,
  resolveDirectLoginReconnectConfig,
  unconnectedTakoformPresets,
  type ExistingConnectionHint,
} from "../../../../../../dashboard/src/views/workspace/connections/takoform-direct-login.ts";
import { jaConnections } from "../../../../../../dashboard/src/i18n/connections/ja.ts";
import { enConnections } from "../../../../../../dashboard/src/i18n/connections/en.ts";
import type {
  ProviderConnection,
  TakoformV1DirectLoginCatalog,
  TakoformV1PresetHost,
} from "../../../../../../dashboard/src/lib/control-api-connections.ts";

test("Store install resolves only the selected verified actor-owned Host origin", () => {
  const host = (id: string, endpoint: string) => ({
    id, ownerAccountId: "account-a", workspaceId: "workspace-a", scope: "workspace",
    provider: "custom.example/acme/host", providerSource: "custom.example/acme/host",
    credentialRecipe: { id: "takoform-v1", authMode: "direct_login", secretPartition: "fixture" },
    displayName: id === "old" ? "Takoserver Rehearsal" : "Takoserver",
    status: "verified", materialization: "sealed", envNames: [],
    scopeHints: { providerSettings: { endpoint } },
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  }) as ProviderConnection;
  const old = host("old", "https://rehearsal.example.test");
  const current = host("current", "https://api-staging.example.test");
  const rows = [old, current];
  const selected = (id: string, status = "verified") =>
    verifiedInstallHostOrigin(rows, { id, status }, current.providerSource, "account-a", "workspace-a");
  expect(selected("old")).toBe("https://rehearsal.example.test");
  expect(selected("current")).toBe("https://api-staging.example.test");
  expect(selected("old", "expired")).toBeUndefined();
  expect(verifiedInstallHostOrigin(rows, { id: "old" }, current.providerSource, "other", "workspace-a")).toBeUndefined();
  expect(verifiedInstallHostOrigin(rows, { id: "old" }, current.providerSource, "account-a", "other")).toBeUndefined();
  expect(verifiedInstallHostOrigin(rows, { id: "old" }, "custom.example/other/host", "account-a", "workspace-a")).toBeUndefined();
  expect(verifiedInstallHostOrigin([{ ...old, status: "revoked" }], { id: "old" }, current.providerSource,
    "account-a", "workspace-a")).toBeUndefined();
  expect(verifiedInstallHostOrigin([host("old", "https://host.example.test/path?token=fixture")],
    { id: "old" }, current.providerSource, "account-a", "workspace-a")).toBeUndefined();
});

const dashboardRoot = resolve(
  import.meta.dir,
  "../../../../../../dashboard/src",
);

function readDashboard(path: string): string {
  return readFileSync(resolve(dashboardRoot, path), "utf8");
}

const providerSource = "registry.opentofu.org/takos-inc/edge";

const presetAlpha: TakoformV1PresetHost = {
  id: "host-alpha",
  label: "Alpha Host",
  labels: { ja: "アルファホスト", en: "Alpha Host" },
  endpoint: "https://api.alpha.example.test",
};

const presetBeta: TakoformV1PresetHost = {
  id: "host-beta",
  label: "Beta Host",
  endpoint: "https://api.beta.example.test",
};

const catalog: TakoformV1DirectLoginCatalog = {
  enabled: true,
  recipeId: "takoform-v1",
  authMode: "direct_login",
  providerSources: [providerSource],
  presets: [presetAlpha, presetBeta],
};

describe("unconnectedTakoformPresets", () => {
  test("a personal or different Workspace connection cannot hide the approved Workspace target", () => {
    const preset = { ...presetAlpha, requiresWorkspaceAllowance: true as const };
    const connection = { credentialRecipe: { id: "takoform-v1" }, status: "verified", scope: "workspace", workspaceId: "ws_a",
      scopeHints: { providerSettings: { endpoint: preset.endpoint } } };
    const available = (row: ExistingConnectionHint) =>
      unconnectedTakoformPresets([preset], catalog, [row], { workspaceId: "ws_a" });
    expect(available(connection)).toEqual([]);
    expect(available({ ...connection, workspaceId: "ws_b" })).toEqual([preset]);
    expect(available({ ...connection, scope: "personal" })).toEqual([preset]);
    expect(available({ ...connection, scopeHints: { providerSettings: { presetId: preset.id } } })).toEqual([preset]);
  });

  test("returns all presets when existingConnections is omitted or empty", () => {
    expect(unconnectedTakoformPresets(catalog.presets, catalog, undefined)).toEqual(
      catalog.presets,
    );
    expect(unconnectedTakoformPresets(catalog.presets, catalog, [])).toEqual(
      catalog.presets,
    );
  });

  test("hides presets matched by providerSettings.presetId", () => {
    const existing: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        scopeHints: { providerSettings: { presetId: "host-alpha" } },
      },
    ];
    expect(unconnectedTakoformPresets(catalog.presets, catalog, existing)).toEqual([
      presetBeta,
    ]);
  });

  test("hides presets matched by normalized providerSettings.endpoint or providerConfig.endpoint", () => {
    const bySettings: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        scopeHints: {
          providerSettings: { endpoint: "HTTPS://API.ALPHA.EXAMPLE.TEST:443/v1/" },
        },
      },
    ];
    expect(unconnectedTakoformPresets(catalog.presets, catalog, bySettings)).toEqual([
      presetBeta,
    ]);

    const byConfig: readonly ExistingConnectionHint[] = [
      {
        status: "pending",
        scope: "workspace",
        scopeHints: {
          providerConfig: { endpoint: "https://api.beta.example.test/" },
        },
      },
    ];
    expect(unconnectedTakoformPresets(catalog.presets, catalog, byConfig)).toEqual([
      presetAlpha,
    ]);
  });

  test("hides presets matched by trimmed displayName or localized preset labels for Takoform connections", () => {
    const byRecipeAndLocalizedLabel: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        displayName: "  アルファホスト  ",
        credentialRecipe: { id: "takoform-v1" },
      },
    ];
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, byRecipeAndLocalizedLabel),
    ).toEqual([presetBeta]);

    const byProviderSourceWithoutRecipe: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        provider: "edge",
        providerSource,
        displayName: "Alpha Host",
      },
    ];
    expect(
      unconnectedTakoformPresets(
        catalog.presets,
        catalog,
        byProviderSourceWithoutRecipe,
      ),
    ).toEqual([presetBeta]);

    const byShortProviderWithoutRecipe: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        provider: "takos-inc/edge",
        displayName: "Beta Host",
      },
    ];
    expect(
      unconnectedTakoformPresets(
        catalog.presets,
        catalog,
        byShortProviderWithoutRecipe,
      ),
    ).toEqual([presetAlpha]);
  });

  test("does not falsely hide a preset when another provider shares the same displayName", () => {
    const cloudflareWithRecipe: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        provider: "cloudflare",
        providerSource: "registry.opentofu.org/cloudflare/cloudflare",
        credentialRecipe: { id: "cloudflare" },
        displayName: "Alpha Host",
      },
    ];
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, cloudflareWithRecipe),
    ).toEqual(catalog.presets);
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, cloudflareWithRecipe, {
        scopedToProvider: true,
      }),
    ).toEqual(catalog.presets);

    const cloudflareWithoutRecipe: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        provider: "cloudflare/cloudflare",
        displayName: "Alpha Host",
      },
    ];
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, cloudflareWithoutRecipe),
    ).toEqual(catalog.presets);
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, cloudflareWithoutRecipe, {
        scopedToProvider: true,
      }),
    ).toEqual(catalog.presets);
  });

  test("ignores revoked, expired, error, and operator-scoped connections", () => {
    const inactiveAndOperator: readonly ExistingConnectionHint[] = [
      {
        status: "revoked",
        scope: "personal",
        displayName: "Alpha Host",
        credentialRecipe: { id: "takoform-v1" },
        scopeHints: {
          providerSettings: {
            presetId: "host-alpha",
            endpoint: presetAlpha.endpoint,
          },
        },
      },
      {
        status: "expired",
        scope: "personal",
        scopeHints: { providerSettings: { presetId: "host-alpha" } },
      },
      {
        status: "error",
        scope: "personal",
        scopeHints: { providerConfig: { endpoint: presetBeta.endpoint } },
      },
      {
        status: "verified",
        scope: "operator",
        displayName: "Beta Host",
        credentialRecipe: { id: "takoform-v1" },
        scopeHints: {
          providerSettings: {
            presetId: "host-beta",
            endpoint: presetBeta.endpoint,
          },
        },
      },
    ];
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, inactiveAndOperator),
    ).toEqual(catalog.presets);
  });

  test("matches provider-scoped InstallSheet candidates only when scopedToProvider is true", () => {
    const candidateOnly: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        displayName: "Alpha Host",
      },
    ];
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, candidateOnly),
    ).toEqual(catalog.presets);
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, candidateOnly, {
        scopedToProvider: true,
      }),
    ).toEqual([presetBeta]);
  });

  test("does not fall through to displayName when an explicit presetId or endpoint points to a different host", () => {
    expect(unconnectedTakoformPresets(catalog.presets, catalog, [{
      status: "verified", scope: "personal", displayName: "Alpha Host",
      credentialRecipe: { id: "takoform-v1" },
      scopeHints: { providerSettings: { presetId: "host-alpha", endpoint: presetBeta.endpoint } },
    }])).toContain(presetAlpha);
    const customEndpointSameName: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        displayName: "Alpha Host",
        credentialRecipe: { id: "takoform-v1" },
        scopeHints: {
          providerSettings: { endpoint: "https://custom.example.test" },
        },
      },
      {
        status: "verified",
        scope: "personal",
        displayName: "Beta Host",
        credentialRecipe: { id: "takoform-v1" },
        scopeHints: {
          providerConfig: { endpoint: "https://other.example.test" },
        },
      },
    ];
    expect(
      unconnectedTakoformPresets(catalog.presets, catalog, customEndpointSameName),
    ).toEqual(catalog.presets);

    const differentPresetIdSameName: readonly ExistingConnectionHint[] = [
      {
        status: "verified",
        scope: "personal",
        displayName: "Alpha Host",
        credentialRecipe: { id: "takoform-v1" },
        scopeHints: {
          providerSettings: { presetId: "host-beta" },
        },
      },
    ];
    expect(
      unconnectedTakoformPresets(
        catalog.presets,
        catalog,
        differentPresetIdSameName,
      ),
    ).toEqual([presetAlpha]);
  });

  test("normalizedHttpsOrigin accepts only credential-free HTTPS URLs", () => {
    expect(normalizedHttpsOrigin("https://API.Example.Test:443/path?q=1")).toBe(
      "https://api.example.test",
    );
    expect(normalizedHttpsOrigin("http://api.example.test")).toBeUndefined();
    expect(
      normalizedHttpsOrigin("https://user:pass@api.example.test"),
    ).toBeUndefined();
    expect(normalizedHttpsOrigin("not-a-url")).toBeUndefined();
  });
});

describe("resolveDirectLoginReconnectConfig", () => {
  const baseConnection = {
    scope: "personal" as const,
    status: "expired" as const,
    credentialRecipe: {
      id: "takoform-v1",
      authMode: "direct_login",
      secretPartition: "provider-credentials",
    },
  };

  test("resolves auto-connected presets stored under providerSettings.presetId and providerSettings.endpoint", () => {
    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerSettings: {
              presetId: "host-beta",
              endpoint: "https://api.beta.example.test/",
            },
          },
        },
        catalog,
      ),
    ).toEqual({
      presetId: "host-beta",
      endpoint: "https://api.beta.example.test",
    });
  });

  test("matches preset by normalized providerSettings.endpoint or providerConfig.endpoint", () => {
    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerSettings: { endpoint: "HTTPS://API.BETA.EXAMPLE.TEST:443/" },
          },
        },
        catalog,
      ),
    ).toEqual({
      presetId: "host-beta",
      endpoint: "https://api.beta.example.test",
    });

    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerConfig: { endpoint: "https://api.alpha.example.test/" },
          },
        },
        catalog,
      ),
    ).toEqual({
      presetId: "host-alpha",
      endpoint: "https://api.alpha.example.test",
    });
  });

  test("never falls back to catalog.presets[0] when an explicit custom endpoint does not match a preset", () => {
    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerSettings: { endpoint: "https://selfhosted.example.test/" },
          },
        },
        catalog,
      ),
    ).toEqual({
      endpoint: "https://selfhosted.example.test",
    });

    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerConfig: { endpoint: "https://custom-host.example.test" },
          },
        },
        catalog,
      ),
    ).toEqual({
      endpoint: "https://custom-host.example.test",
    });

    // Retired preset with an explicit endpoint reconnects directly to that endpoint.
    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerSettings: {
              presetId: "retired-preset",
              endpoint: "https://retired.example.test",
            },
          },
        },
        catalog,
      ),
    ).toEqual({
      endpoint: "https://retired.example.test",
    });

    // Unknown preset without an endpoint refuses to silently redirect to presets[0].
    expect(
      resolveDirectLoginReconnectConfig(
        {
          ...baseConnection,
          scopeHints: {
            providerSettings: { presetId: "retired-preset" },
          },
        },
        catalog,
      ),
    ).toBeUndefined();
  });

  test("reconnection needs an unambiguous saved target and never guesses by catalog order", () => {
    expect(resolveDirectLoginReconnectConfig(baseConnection, catalog)).toBeUndefined();
    for (const scopeHints of [
      { providerSettings: { endpoint: "https://api.alpha.example.test/path", presetId: "host-alpha" } },
      { providerSettings: { endpoint: presetAlpha.endpoint }, providerConfig: { endpoint: presetBeta.endpoint } },
      { providerSettings: { endpoint: "http://api.beta.example.test" } },
    ]) {
      expect(resolveDirectLoginReconnectConfig({ ...baseConnection, scopeHints }, catalog)).toBeUndefined();
    }
    expect(resolveDirectLoginReconnectConfig({
      ...baseConnection, scopeHints: { providerSettings: { presetId: "host-beta" } },
    }, catalog)).toEqual({ presetId: "host-beta", endpoint: presetBeta.endpoint });
    expect(resolveDirectLoginReconnectConfig({
      ...baseConnection, scopeHints: { providerSettings: { presetId: "host-beta", endpoint: "https://original.example" } },
    }, catalog)).toEqual({ endpoint: "https://original.example" });
    expect(
      resolveDirectLoginReconnectConfig(
        { ...baseConnection, scope: "operator" },
        catalog,
      ),
    ).toBeUndefined();
    expect(
      resolveDirectLoginReconnectConfig(
        { ...baseConnection, status: "revoked" },
        catalog,
      ),
    ).toBeUndefined();
  });
});

describe("Protocol-neutral Takoform v1 Direct Login form structure", () => {
  test("ConnectionCreateForm removes presetMatch hijack, puts Host URL primary first, demotes unconnected presets, and wires callers", () => {
    const form = readDashboard(
      "views/workspace/connections/ConnectionCreateForm.tsx",
    );
    const css = readDashboard("styles/connection-create.css");
    const tab = readDashboard("views/workspace/tabs/ConnectionsTab.tsx");
    const appSettings = readDashboard("views/app/AppSettingsSection.tsx");
    const installSheet = readDashboard("views/new/InstallSheet.tsx");

    expect(form).not.toContain("presetMatch");
    expect(jaConnections["conn.directLogin.customEndpointLabel"]).toBe("Host URL");
    expect(enConnections["conn.directLogin.customEndpointLabel"]).toBe("Host URL");

    const directLoginStart = form.indexOf('data-testid="takoform-v1-direct-login"');
    const directLoginEnd = form.indexOf("when={isGenericEnvProvider()}", directLoginStart);
    const directLoginBlock = form.slice(directLoginStart, directLoginEnd);
    const hostFormIdx = directLoginBlock.indexOf('id="connection-direct-login-endpoint"');
    const presetsIdx = directLoginBlock.indexOf('class="wc-direct-login-presets"');
    expect(hostFormIdx).toBeGreaterThan(0);
    expect(presetsIdx).toBeGreaterThan(hostFormIdx);
    expect(directLoginBlock).toContain("noValidate");
    expect(directLoginBlock).toContain("isImeComposing(event)");
    expect(directLoginBlock).toContain("readOnly={directLoginBusy()}");
    expect(directLoginBlock).not.toContain("disabled={directLoginBusy()}");
    expect(directLoginBlock).toContain('variant="primary"');
    expect(directLoginBlock).toContain('variant="secondary"');
    expect(directLoginBlock).toContain('size="sm"');

    // Preset block never uses primary variant.
    const presetsBlock = directLoginBlock.slice(
      presetsIdx,
      directLoginBlock.indexOf("directLoginPending()", presetsIdx),
    );
    expect(presetsBlock).not.toContain('variant="primary"');

    expect(css).toContain(".wc-direct-login-presets");
    expect(css).toContain(".wc-form input[readonly]");
    expect(tab).toContain("existingConnections=");
    expect(appSettings).toContain("existingConnections={props.connections}");
    expect(installSheet).toContain("existingConnections={requirement().candidates}");
  });
});

describe("Host connection details", () => {
  test("only a bare HTTPS origin can become the saved Host label", () => {
    expect(hostInputOrigin(" https://Example.test:8443/ ")).toBe("https://example.test:8443");
    for (const value of ["http://example.test", "https://user@example.test", "https://x.test/path",
      "https://x.test?key=fixture", "https://x.test#fixture", "https://x.test/..", "https://x.test\\path"]) {
      expect(hostInputOrigin(value)).toBeUndefined();
    }
  });

  test("editing a configured Host invalidates the typed token, including the legacy API root", () => {
    expect(hostTargetChanged({ server: "https://HOST.test:443/" }, "server", "https://host.test", "server")).toBeFalse();
    expect(hostTargetChanged({ "config:host_api_root": "https://host.test/old" }, "config:host_api_root", "https://host.test/new")).toBeTrue();
    expect(hostTargetChanged({}, "config:endpoint", "https://host.test")).toBeFalse();
    for (const key of ["custom_endpoint", "config:endpoint", "config:host_api_root"]) {
      const draft = { [key]: "https://first.test" };
      expect(hostTargetChanged(draft, key, "https://other.test", "custom_endpoint")).toBe(true);
      expect(hostTargetChanged(draft, key, "", "custom_endpoint")).toBe(true);
      expect(hostTargetChanged(draft, key, draft[key]!, "custom_endpoint")).toBe(false);
      expect(hostTargetChanged(draft, "config:space", "other", "custom_endpoint")).toBe(false);
    }
  });

  test("reads only the Host hint and never guesses missing or conflicting targets", () => {
    const host = { credentialRecipe: { id: "takoform-v1" } };
    const providerSettings = { endpoint: "https://first.test", token: "unused" };
    const providerConfig = { endpoint: "https://other.test", host_api_root: "https://other.test/private" };
    expect(savedHostOrigin({ ...host, scopeHints: { providerSettings } })).toBe("https://first.test");
    expect(savedHostOrigin({ credentialRecipe: { id: "takoform" }, scopeHints: { providerConfig } }))
      .toBe("https://other.test");
    expect(savedHostOrigin({ ...host, scopeHints: { providerSettings, providerConfig } })).toBeUndefined();
    expect(savedHostOrigin({ ...host, displayName: "https://guess.test" })).toBeUndefined();
    expect(savedHostOrigin({ scopeHints: { providerSettings } })).toBeUndefined();
  });
});
