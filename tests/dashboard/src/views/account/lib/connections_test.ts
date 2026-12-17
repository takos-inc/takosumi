import { expect, test } from "bun:test";

import {
  filterProviderSetupOptionsByAllowedProviders,
  groupProviderSetupOptions,
  providerSetupOptionsFromCredentialRecipes,
} from "../../../../../../dashboard/src/views/account/lib/connections.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../../../../providers/credential-recipes.generated.ts";

test("service-installed CredentialRecipe presentation becomes the complete guided form", () => {
  const options = providerSetupOptionsFromCredentialRecipes(
    [
      {
        id: "example",
        displayName: "Example Cloud",
        secretPartition: "provider:example",
        terraformSource: [
          "example/example",
          "registry.opentofu.org/example/example",
        ],
        authModes: {
          token: {
            env: {
              EXAMPLE_ACCOUNT: { from: "value", name: "account" },
              EXAMPLE_TOKEN: { from: "secret", name: "token" },
              EXAMPLE_ALIAS: { from: "value", name: "account" },
              EXAMPLE_EPHEMERAL: {
                from: "generated",
                name: "ephemeral",
              },
            },
            inputHints: {
              EXAMPLE_ACCOUNT: {
                label: { en: "Account", ja: "アカウント" },
                placeholder: { en: "acct_123", ja: "アカウント ID" },
              },
              // A false hint must never expose recipe-declared secret material.
              EXAMPLE_TOKEN: { label: "Token", secret: false },
              EXAMPLE_ALIAS: { hidden: true },
            },
            presentation: {
              showInConnectionSetup: true,
              displayName: { en: "Access token", ja: "アクセストークン" },
              description: {
                en: "Use a scoped token.",
                ja: "限定トークンを使います。",
              },
              setupGuide: {
                url: "https://example.test/tokens",
                steps: [
                  { en: "Create a token.", ja: "トークンを作成します。" },
                ],
              },
            },
          },
          api_only: {
            env: { EXAMPLE_OTHER: { from: "secret" } },
          },
        },
      },
    ],
    "ja-JP",
  );

  expect(options).toEqual([
    {
      id: "recipe:example:token",
      providerSource: "example/example",
      providerAliases: ["registry.opentofu.org/example/example"],
      credentialRecipe: {
        id: "example",
        authMode: "token",
        secretPartition: "provider:example",
      },
      providerLabel: "Example Cloud",
      authModeLabel: "アクセストークン",
      label: "Example Cloud (アクセストークン)",
      description: "限定トークンを使います。",
      setupGuide: {
        url: "https://example.test/tokens",
        steps: ["トークンを作成します。"],
      },
      fields: [
        {
          name: "EXAMPLE_ACCOUNT",
          destination: "env",
          label: "アカウント",
          placeholder: "アカウント ID",
          required: true,
          secret: false,
        },
        {
          name: "EXAMPLE_TOKEN",
          destination: "env",
          label: "Token",
          required: true,
          secret: true,
        },
      ],
    },
  ]);
});

test("legacy takoform is hidden from setup while takoform-v1 is shown for edge and takoform", () => {
  const legacyOptions = providerSetupOptionsFromCredentialRecipes(
    REFERENCE_CREDENTIAL_RECIPES.filter(({ id }) => id === "takoform"),
    "ja",
  );
  expect(legacyOptions).toEqual([]);

  const v1Options = providerSetupOptionsFromCredentialRecipes(
    REFERENCE_CREDENTIAL_RECIPES.filter(({ id }) => id === "takoform-v1"),
    "ja",
  );
  expect(v1Options.map(({ credentialRecipe }) => credentialRecipe.authMode)).toEqual([
    "token",
  ]);
  expect(v1Options[0]?.providerSource).toBe("registry.opentofu.org/takos-inc/edge");
  expect(v1Options[0]?.providerAliases).toContain("registry.opentofu.org/takos-inc/takoform");
  expect(v1Options[0]?.fields.filter(field => field.endpoint).map(field => field.name)).toEqual(["TAKOFORM_ENDPOINT"]);
  expect(v1Options[0]?.fields.map(({ name, destination, required, secret }) => [
    name,
    destination,
    required,
    secret,
  ])).toEqual([
    ["TAKOFORM_ENDPOINT", "env", true, false],
    ["TAKOFORM_TOKEN", "env", true, true],
    ["TAKOFORM_ALLOWANCE_ID", "env", false, false],
  ]);
});

test("providerConfig input hints separate settings from env tokens in setup forms", () => {
  const legacyRecipe = REFERENCE_CREDENTIAL_RECIPES.find(({ id }) => id === "takoform");
  expect(legacyRecipe).toBeDefined();
  const hostV2Mode = legacyRecipe!.authModes["host-v2-worker-token"]!;
  const options = providerSetupOptionsFromCredentialRecipes(
    [
      {
        ...legacyRecipe!,
        authModes: {
          "host-v2-worker-token": {
            ...hostV2Mode,
            presentation: {
              ...hostV2Mode.presentation,
              showInConnectionSetup: true,
            },
          },
        },
      },
    ],
    "ja",
  );
  expect(options).toHaveLength(1);
  expect(options[0]?.providerSource).toBe("registry.terraform.io/tako0614/takoform");
  expect(options[0]?.fields).toEqual([
    { name: "TAKOFORM_TOKEN", destination: "env", label: "Token", required: true, secret: true },
    { name: "endpoint", destination: "providerConfig", label: "Hostの接続先URL", required: true, secret: false },
    { name: "host_api_root", destination: "providerConfig", label: "Host APIのルートURL", required: true, secret: false },
    { name: "space", destination: "providerConfig", label: "Space", required: true, secret: false },
    { name: "store_id", destination: "providerConfig", label: "操作記録ストアID", required: true, secret: false },
    { name: "intent_store_slot", destination: "providerConfig", label: "操作記録ストアのスロット", required: true, secret: false },
  ]);
});

test("recipes without explicit setup presentation are not UI options or execution denials", () => {
  expect(
    providerSetupOptionsFromCredentialRecipes(
      [
        {
          id: "api-only",
          displayName: "API only",
          secretPartition: "provider:api-only",
          terraformSource: ["example/api-only"],
          authModes: {
            token: { env: { API_TOKEN: { from: "secret" } } },
          },
        },
        {
          id: "generic-env",
          displayName: "Generic env",
          secretPartition: "provider-credentials",
          terraformSource: "*",
          authModes: {
            env: {
              env: { "*": { from: "user_defined" } },
              presentation: { showInConnectionSetup: true },
            },
          },
        },
      ],
      "en",
    ),
  ).toEqual([]);
});

test("filterProviderSetupOptionsByAllowedProviders keeps only permitted providers when TAKOSUMI_ALLOWED_PROVIDERS is set and preserves all when unrestricted", () => {
  const allOptions = providerSetupOptionsFromCredentialRecipes(
    REFERENCE_CREDENTIAL_RECIPES,
    "ja",
  );
  expect(allOptions.length).toBeGreaterThan(2);

  // Unrestricted (OSS self-host / BYOC) keeps every setup option.
  expect(filterProviderSetupOptionsByAllowedProviders(allOptions, undefined)).toEqual(
    allOptions,
  );
  expect(filterProviderSetupOptionsByAllowedProviders(allOptions, ["*"])).toEqual(
    allOptions,
  );

  // Restricted free-tier allowlist exposes only Takoform v1 (no dead-end AWS/Cloudflare/Hetzner choices).
  const filtered = filterProviderSetupOptionsByAllowedProviders(allOptions, [
    "registry.opentofu.org/takos-inc/edge",
    "registry.opentofu.org/takos-inc/takoform",
    "registry.opentofu.org/hashicorp/random",
  ]);
  expect(filtered.map((option) => option.id)).toEqual(["recipe:takoform-v1:token"]);
  expect(filtered[0]?.providerLabel).toBe("Takoform v1");
  expect(filtered[0]?.authModeLabel).toBe("API トークン");
  expect(filtered[0]?.label).toBe("Takoform v1 (API トークン)");
});

test("groupProviderSetupOptions deduplicates providers so each provider appears once with clean labels and zero em-dashes", () => {
  for (const locale of ["ja", "en"] as const) {
    const options = providerSetupOptionsFromCredentialRecipes(
      REFERENCE_CREDENTIAL_RECIPES,
      locale,
    );
    const groups = groupProviderSetupOptions(options);
    // Every group id is unique and carries zero em-dashes anywhere in its labels.
    expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);
    expect(groups.length).toBeLessThan(options.length);
    for (const group of groups) {
      expect(group.providerLabel).not.toContain("\u2014");
      expect(group.options.length).toBeGreaterThan(0);
      for (const option of group.options) {
        expect(option.providerLabel).not.toContain("\u2014");
        expect(option.authModeLabel).not.toContain("\u2014");
        expect(option.label).not.toContain("\u2014");
      }
    }
    const cloudflare = groups.find((group) => group.id === "cloudflare");
    expect(cloudflare?.providerLabel).toBe("Cloudflare");
    expect(cloudflare?.options.length).toBeGreaterThan(1);
    const aws = groups.find((group) => group.id === "aws");
    expect(aws?.providerLabel).toBe("AWS");
    expect(aws?.options).toHaveLength(1);
  }
});
