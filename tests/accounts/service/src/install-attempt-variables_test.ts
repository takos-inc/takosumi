import { expect, test } from "bun:test";
import type { CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import type { InstallConfig } from "takosumi-contract/install-configs";
import {
  attemptInputFacts,
  checkAttemptVariables,
  committedAttemptReviewSummary,
} from "../../../../accounts/service/src/control/install-attempt-facts.ts";
import type { StoredGitInstallPlan } from "../../../../core/domains/install-plans/store.ts";

const publicUrlVariable = "public_url";
const acceptedProjections = (urlVariable = publicUrlVariable) => [
  { kind: "public_endpoint", variables: { url: urlVariable } },
  {
    kind: "oidc_client",
    variables: {
      accountsUrl: "accounts_url",
      issuerUrl: "issuer_url",
      clientId: "client_id",
      redirectUri: "redirect_uri",
    },
    callbackPath: "/auth/oidc/callback",
    scopes: ["openid"],
  },
] as const;

function config(options: {
  readonly accepted?: boolean;
  readonly repositoryProfile?: boolean;
  readonly requiredSetting?: boolean;
  readonly publicUrlVariable?: string;
  readonly variableMapping?: InstallConfig["variableMapping"];
  readonly installExperience?: InstallConfig["installExperience"];
} = {}): InstallConfig {
  const repositoryProfile = options.repositoryProfile ?? true;
  const endpointVariable = options.publicUrlVariable ?? publicUrlVariable;
  return {
    id: "cfg_install_attempt_variables",
    name: "install-attempt-test",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    variableMapping: options.variableMapping ?? {},
    variablePresentation: [
      {
        name: endpointVariable,
        type: "string",
        required: false,
        label: { ja: "公開 URL", en: "Public URL" },
      },
      ...(endpointVariable === publicUrlVariable
        ? []
        : [{
            name: publicUrlVariable,
            type: "string" as const,
            required: false,
            label: { ja: "任意 URL", en: "Optional URL" },
          }]),
      {
        name: "optional_setting",
        type: "string",
        required: false,
        label: { ja: "任意設定", en: "Optional setting" },
      },
      {
        name: "required_setting",
        type: "string",
        required: options.requiredSetting === true,
        label: { ja: "必須設定", en: "Required setting" },
      },
      {
        name: "number_setting",
        type: "number",
        required: false,
        label: { ja: "数値設定", en: "Number setting" },
      },
    ],
    outputAllowlist: {},
    policy: {},
    ...(repositoryProfile
      ? {
          internal: {
            reason: "per_install_overrides" as const,
            sourceSnapshotId: "snapshot_install_attempt_variables",
            repositoryInstallUxDigest: `sha256:${"a".repeat(64)}`,
          },
        }
      : {}),
    installExperience: options.installExperience ?? {
      projections: acceptedProjections(endpointVariable),
      ...(options.accepted === false
        ? {}
        : { repositoryInstallUx: { status: "accepted" as const } }),
    },
  };
}

function inputFacts(installConfig: InstallConfig = config()) {
  const result = attemptInputFacts({
    modulePath: ".",
    report: {
      rootProviderRequirements: [],
      resources: [],
      rootModuleVariableDeclarations: [],
    } as unknown as CapsuleCompatibilityReport,
    installConfig,
    baseConfig: installConfig,
    repositoryManifest: true,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("expected install attempt input facts");
  return result.facts;
}

test("standard public URL hint requires accepted unambiguous roles, no secret/default or host override", () => {
  const base = { ...config(), variableMapping: {}, variablePresentation: [], installExperience: {} };
  const install: InstallConfig = { ...config(), variablePresentation: [
    { name: "address", type: "string", format: "cloudflare-workers-url", required: true, label: { en: "URL" } },
    { name: "name", type: "string", defaultValue: { source: "capsule_name" }, label: { en: "Name" } },
  ], installExperience: { repositoryInstallUx: { status: "accepted" }, projections: [
    { kind: "public_endpoint", variables: { url: "address" } }, { kind: "service_name", variable: "name" },
  ] } };
  const presentation = (next = install, host: InstallConfig = base) => {
    const result = attemptInputFacts({ modulePath: ".", report: { rootProviderRequirements: [], resources: [] } as unknown as CapsuleCompatibilityReport,
      installConfig: next, baseConfig: host, repositoryManifest: true });
    if (!result.ok) throw new Error(result.message);
    return result.facts.variables.find((field) => field.name === "address");
  };
  expect(presentation()?.publicEndpoint).toEqual({ serviceNameVariable: "name", serviceNameSource: "capsule_name" });
  for (const patch of [
    { internal: undefined },
    { installExperience: { projections: install.installExperience!.projections } },
    { installExperience: { ...install.installExperience, projections: [{ kind: "public_endpoint", variables: { url: "address" } }] } },
    { installExperience: { ...install.installExperience, projections: [...install.installExperience!.projections!, { kind: "service_name", variable: "other" }] } },
    ...[{ format: "url" }, { format: "future-url" }, { secret: true, required: false }, { defaultValue: { source: "literal", value: "https://supplied.example" } }]
      .map((field) => ({ variablePresentation: [{ ...install.variablePresentation![0]!, ...field }, install.variablePresentation![1]!] })),
  ] as Partial<InstallConfig>[]) expect(presentation({ ...install, ...patch })?.publicEndpoint).toBeUndefined();
  for (const name of ["address", "name"]) expect(presentation(install, { ...base, variableMapping: { [name]: "host-owned" } })?.publicEndpoint).toBeUndefined();
});

test("committed review exposes only values backed by accepted non-secret repository presentation", () => {
  const installConfig: InstallConfig = {
    ...config({ variableMapping: {
      public_url: "https://app.example.test",
      api_token: "do-not-project-token",
      generic_setting: "do-not-project-generic",
      unrelated_url: "https://another.example.test",
    } }),
    variablePresentation: [
      { name: "public_url", type: "string", format: "cloudflare-workers-url", label: { ja: "URL", en: "URL" } },
      { name: "service_name", type: "string", defaultValue: { source: "capsule_name" }, label: { en: "Name" } },
      { name: "api_token", type: "string", label: { ja: "Token", en: "Token" } },
      { name: "unrelated_url", type: "string", label: { en: "Unrelated URL" } },
    ],
    installExperience: { repositoryInstallUx: { status: "accepted" }, projections: [
      ...acceptedProjections(), { kind: "service_name", variable: "service_name" },
    ] },
  };
  const plan = {
    sourceSnapshotId: "snapshot_install_attempt_variables",
    installConfigBaseId: "cfg_base",
    capsule: { name: "example", environment: "production" },
    options: { interfaceLinks: [
      { requirementKey: "storage", choice: { kind: "interface", interfaceId: "if_storage" } },
      { requirementKey: "cache", choice: { kind: "later" } },
    ] },
    autoSelectedInterfaceKeys: ["storage"],
    attemptFacts: { inputs: {
      modulePath: ".",
      requirements: [],
      resources: [],
      variables: [
        { name: "public_url", type: "string", required: false, sensitive: false },
        { name: "api_token", type: "string", required: false, sensitive: true },
        { name: "generic_setting", type: "string", required: false, sensitive: true },
        { name: "unrelated_url", type: "string", required: false, sensitive: false },
      ],
    } },
  } as unknown as StoredGitInstallPlan;
  const bindingSet = {
    id: "pbs_review", workspaceId: "ws_review", capsuleId: "cap_review",
    environment: "production", bindings: [], createdAt: "", updatedAt: "",
  };
  const baseConfig: InstallConfig = {
    ...config(), id: "cfg_base", variableMapping: {}, variablePresentation: [],
  };
  const summary = committedAttemptReviewSummary({
    plan, installConfig, baseConfig, bindingSet, connections: [],
  });
  expect(summary.settings).toEqual([
    { name: "public_url", type: "string", required: false, sensitive: false, set: true,
      value: "https://app.example.test", publicEndpoint: true },
    { name: "api_token", sensitive: true, set: true },
    { name: "generic_setting", sensitive: true, set: true },
    { name: "unrelated_url", type: "string", required: false, sensitive: false, set: true,
      value: "https://another.example.test" },
  ]);
  expect(summary.interfaces).toEqual([
    { requirementKey: "storage", choice: { kind: "interface", interfaceId: "if_storage" }, autoSelected: true },
    { requirementKey: "cache", choice: { kind: "later" }, autoSelected: false },
  ]);
  expect(JSON.stringify(summary)).not.toContain("do-not-project");
  const untrusted = committedAttemptReviewSummary({
    plan, installConfig: {
      ...installConfig,
      internal: { reason: "per_install_overrides", genericOpenTofuVariableContractDigest: "digest" },
    },
    baseConfig, bindingSet, connections: [],
  });
  expect(untrusted.settings[0]).toEqual({ name: "public_url", sensitive: true, set: true });
  expect(JSON.stringify(untrusted)).not.toContain("https://app.example.test");
  const missingBase = committedAttemptReviewSummary({
    plan: { ...plan, installConfigBaseId: undefined }, installConfig,
    bindingSet, connections: [],
  });
  expect(missingBase.settings[0]).toEqual({ name: "public_url", sensitive: true, set: true });
  expect(JSON.stringify(missingBase)).not.toContain("https://app.example.test");
  const operatorOwned = committedAttemptReviewSummary({
    plan, installConfig,
    baseConfig: { ...baseConfig, variableMapping: { public_url: "operator-private-value" } },
    bindingSet, connections: [],
  });
  expect(operatorOwned.settings[0]).toEqual({ name: "public_url", sensitive: true, set: true });
  expect(JSON.stringify(operatorOwned)).not.toContain("operator-private-value");
  const unmarked = committedAttemptReviewSummary({
    plan, installConfig: { ...installConfig, variableMapping: {
      ...installConfig.variableMapping, public_url: "https://app.example.test/path",
    } }, baseConfig, bindingSet, connections: [],
  });
  expect(unmarked.settings[0]?.publicEndpoint).toBeUndefined();
});

test("provided accepted repository OIDC public URL must be a canonical HTTPS origin", () => {
  const facts = inputFacts();
  expect(
    checkAttemptVariables(facts, {
      [publicUrlVariable]: "https://app.example.test",
      optional_setting: "ordinary value",
    }),
  ).toEqual({ ok: true });

  for (const value of [
    "",
    " ",
    "https://app.example.test ",
    "http://app.example.test",
    "https://app.example.test/path",
    "https://app.example.test/",
    "https://app.example.test:443",
    "https://app.example.test:8443",
    "https://app.example.test?query=1",
    "https://app.example.test#fragment",
    "https://user@app.example.test",
    "https://user:pass@app.example.test",
    "https://APP.example.test",
  ]) {
    const result = checkAttemptVariables(facts, { [publicUrlVariable]: value });
    expect(result).toEqual({
      ok: false,
      reason: "install_variable_invalid",
      names: [publicUrlVariable],
    });
    if (value.length > 0) expect(JSON.stringify(result)).not.toContain(value);
  }
});

test("an absent optional endpoint remains allowed and existing required/type checks remain", () => {
  const facts = inputFacts();
  expect(checkAttemptVariables(facts, {})).toEqual({ ok: true });
  expect(checkAttemptVariables(facts, { number_setting: "wrong type" })).toEqual({
    ok: false,
    reason: "install_variable_type_mismatch",
    names: ["number_setting"],
  });
  expect(checkAttemptVariables(facts, { unrelated: "value" })).toEqual({
    ok: false,
    reason: "install_variable_unknown",
    names: ["unrelated"],
  });
  expect(
    checkAttemptVariables(inputFacts(config({ requiredSetting: true })), {}),
  ).toEqual({
    ok: false,
    reason: "install_variable_required",
    names: ["required_setting"],
  });

  const legacyFacts = {
    modulePath: ".",
    resources: [],
    requirements: [],
    variables: [
      {
        name: publicUrlVariable,
        type: "string" as const,
        required: false,
        sensitive: false,
      },
    ],
  };
  expect(
    checkAttemptVariables(legacyFacts, { [publicUrlVariable]: "http://legacy" }),
  ).toEqual({ ok: true });

  const operatorDefaults = config({
    repositoryProfile: false,
    variableMapping: { [publicUrlVariable]: "https://operator.example.test" },
  });
  expect(checkAttemptVariables(inputFacts(operatorDefaults), {})).toEqual({ ok: true });

  const renamedEndpointFacts = inputFacts(config({
    publicUrlVariable: "application_origin",
  }));
  expect(
    checkAttemptVariables(renamedEndpointFacts, {
      application_origin: "https://app.example.test",
      public_url: "http://ordinary-value",
    }),
  ).toEqual({ ok: true });
  expect(
    checkAttemptVariables(renamedEndpointFacts, {
      application_origin: "http://invalid.example.test",
      public_url: "https://ordinary-value",
    }),
  ).toEqual({
    ok: false,
    reason: "install_variable_invalid",
    names: ["application_origin"],
  });
});

test("manual, unaccepted and binding-delivered projections do not gain URL validation", () => {
  const manual = config({ repositoryProfile: false });
  expect(
    checkAttemptVariables(inputFacts(manual), { [publicUrlVariable]: "http://legacy" }),
  ).toEqual({ ok: true });

  const unaccepted = config({ accepted: false });
  expect(
    checkAttemptVariables(inputFacts(unaccepted), { [publicUrlVariable]: "http://legacy" }),
  ).toEqual({ ok: true });

  const bindingDelivered = config({
    installExperience: {
      projections: [
        {
          kind: "oidc_client",
          variables: {},
          callbackPath: "/auth/oidc/callback",
          scopes: ["openid"],
        },
      ],
      repositoryInstallUx: { status: "accepted" },
    },
  });
  expect(bindingDelivered.internal?.repositoryInstallUxDigest).toBe(
    `sha256:${"a".repeat(64)}`,
  );
  expect(
    checkAttemptVariables(inputFacts(bindingDelivered), {
      [publicUrlVariable]: "http://legacy",
    }),
  ).toEqual({ ok: true });
});

test("a malformed accepted repository profile fails closed without exposing parser details", () => {
  const malformed = config({
    installExperience: {
      projections: [
        ...acceptedProjections(),
        { kind: "public_endpoint", variables: { url: "second_url" } },
      ],
      repositoryInstallUx: { status: "accepted" },
    },
  });
  const result = attemptInputFacts({
    modulePath: ".",
    report: {
      rootProviderRequirements: [],
      resources: [],
      rootModuleVariableDeclarations: [],
    } as unknown as CapsuleCompatibilityReport,
    installConfig: malformed,
    baseConfig: malformed,
    repositoryManifest: true,
  });
  expect(result).toEqual({
    ok: false,
    code: "repository_install_ux_profile_invalid",
    message: "This app's reviewed sign-in settings are invalid.",
  });
  expect(JSON.stringify(result)).not.toContain("public_url");
});

test("only an exact required repository secret is offered as a write-only attempt input", () => {
  const secret = { name: "service_key", type: "string" as const, required: true,
    secret: true, label: { en: "Service key" } };
  const optional = { name: "optional_key", type: "string" as const, required: false,
    secret: true, label: { en: "Optional key" } };
  const install = { ...config(), variablePresentation: [secret, optional] };
  const report = { rootProviderRequirements: [], resources: [] } as unknown as CapsuleCompatibilityReport;
  const facts = attemptInputFacts({ modulePath: ".", report, installConfig: install,
    baseConfig: config(), repositoryManifest: true, moduleSecretNames: ["service_key"] });
  expect(facts).toEqual({ ok: true, facts: expect.objectContaining({ variables: [{
    name: "service_key", type: "string", required: true, sensitive: true,
    label: { en: "Service key" },
  }] }) });
  if (!facts.ok) throw new Error("expected write-only secret input");
  expect(checkAttemptVariables(facts.facts, { service_key: "private-value" })).toEqual({ ok: true });
  expect(checkAttemptVariables(facts.facts, {})).toEqual({
    ok: false, reason: "install_variable_required", names: ["service_key"],
  });
  expect(checkAttemptVariables(facts.facts, { service_key: "private-value", optional_key: "x" })).toEqual({
    ok: false, reason: "install_variable_unknown", names: ["optional_key"],
  });
  expect(JSON.stringify(facts)).not.toContain("private-value");
  expect(attemptInputFacts({ modulePath: ".", report, installConfig: install,
    baseConfig: config(), repositoryManifest: true })).toEqual({
    ok: false, code: "repository_install_ux_secret_materialization_required",
    message: "This app needs a secret setting that Takosumi cannot accept at install time yet.",
  });
});

test("generic scanner defaults stay installable while true/null flags cannot persist", () => {
  const install = config({ repositoryProfile: false });
  const report = (declarations: CapsuleCompatibilityReport["rootModuleVariableDeclarations"]) => ({
    rootProviderRequirements: [], resources: [], rootModuleVariableDeclarations: declarations,
  }) as unknown as CapsuleCompatibilityReport;
  for (const declaration of [
    { name: "token", type: "string" as const, hasDefault: false, sensitive: true, ephemeral: true },
    { name: "unknown", type: "string" as const, hasDefault: false, sensitive: null },
    { name: "ephemeral", type: "string" as const, hasDefault: false, ephemeral: null },
  ]) {
    expect(attemptInputFacts({ modulePath: ".", report: report([declaration]),
      installConfig: install, baseConfig: install, repositoryManifest: false })).toEqual({
        ok: false, code: "generic_opentofu_sensitive_variable_unsupported",
        message: "This app requires a setting that cannot be safely stored during a generic install.",
      });
  }
  const optional = attemptInputFacts({ modulePath: ".", report: report([
    { name: "token", type: "string", hasDefault: true, sensitive: true, ephemeral: true },
    { name: "public_setting", type: "string", hasDefault: false },
  ]), installConfig: install, baseConfig: install, repositoryManifest: false });
  expect(optional.ok).toBe(true);
  if (!optional.ok) throw new Error("expected safe public input");
  expect(optional.facts.variables.map((variable) => variable.name)).toEqual(["public_setting"]);
});
