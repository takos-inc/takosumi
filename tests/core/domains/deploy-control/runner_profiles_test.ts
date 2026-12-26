import { NOOP_BILLING_ENFORCEMENT, NOOP_QUOTA_POLICY, NOOP_SHOWBACK_RATER } from "takosumi-contract/billing";
import { expect, test } from "bun:test";
import {
  createDefaultRunnerProfiles,
  defaultProviderMirrorRequiredForProfile,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
  DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
  parseEnabledRunnerProfileIds,
  resolveEnabledRunnerProfiles,
} from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { evaluatePolicy } from "../../../../core/domains/deploy-control/policy.ts";
import {
  InMemoryOpenTofuControlStore,
} from "../../../../core/domains/deploy-control/store.ts";
import { OpenTofuController } from "../../../../core/domains/deploy-control/mod.ts";

const SEEDS = createDefaultRunnerProfiles(123);

test("seeds one provider-neutral OpenTofu profile", () => {
  expect(SEEDS).toHaveLength(1);
  expect(SEEDS[0]).toMatchObject({
    id: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: ["*"],
    requireProviderBindings: false,
    networkPolicy: { mode: "operator-managed" },
  });
  expect(SEEDS[0]?.labels).toBeUndefined();
  expect(SEEDS[0]?.networkPolicy?.allowedHosts).toBeUndefined();
  expect(SEEDS[0]?.networkPolicy?.allowedHostPatterns).toBeUndefined();
});

test("finite provider eligibility does not turn on mirror-only installation", () => {
  expect(defaultProviderMirrorRequiredForProfile({
    ...SEEDS[0]!, allowedProviders: ["registry.internal.example:8443/acme/widgets"],
  })).toBe(false);
});

test("empty profile configuration selects the provider-neutral default", () => {
  for (const input of [undefined, "", "   ", " , ,"]) {
    expect(parseEnabledRunnerProfileIds(input)).toEqual([
      DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
    ]);
    expect(
      resolveEnabledRunnerProfiles(SEEDS, input).map((row) => row.id),
    ).toEqual([DEFAULT_OPENTOFU_RUNNER_PROFILE_ID]);
  }
});

test("explicit profile ids are trimmed and operator-curated", () => {
  const privateNetwork = {
    ...SEEDS[0]!,
    id: "private-network",
    lifecycle: { state: "candidate" } as const,
    networkPolicy: { mode: "operator-managed" },
  };
  const enabled = resolveEnabledRunnerProfiles(
    [...SEEDS, privateNetwork],
    " private-network, opentofu-default ",
  );
  expect(enabled.map((row) => row.id)).toEqual([
    "private-network",
    DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
  ]);
  expect(enabled.every((row) => row.lifecycle.state === "active")).toBe(true);
  expect(enabled.every((row) => row.labels === undefined)).toBe(true);
});

test("an unknown explicit profile id fails closed", () => {
  expect(() => resolveEnabledRunnerProfiles(SEEDS, "missing")).toThrow(
    "unknown runner profile id missing",
  );
});

test("duplicate explicit profile ids fail closed", () => {
  expect(() =>
    resolveEnabledRunnerProfiles(SEEDS, "opentofu-default,opentofu-default"),
  ).toThrow("duplicate enabled runner profile id opentofu-default");
});

test("duplicate configured profile ids fail closed", () => {
  expect(() =>
    resolveEnabledRunnerProfiles([...SEEDS, SEEDS[0]!], undefined),
  ).toThrow("duplicate runner profile id opentofu-default");
});

test("malformed profile catalogs fail before controller seeding", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const malformed = {
    ...SEEDS[0]!,
    id: "malformed",
    stateBackend: undefined,
  };

  expect(() =>
    new OpenTofuController({
      store,
      runnerProfiles: [malformed] as never,
    }),
  ).toThrow("runner profile malformed.stateBackend");
  expect(await store.listRunnerProfiles()).toEqual([]);
});

test("controller rejects unknown nested profile keys before controller seeding", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const malformed = {
    ...SEEDS[0]!,
    id: "nested-malformed",
    lifecycle: {
      ...SEEDS[0]!.lifecycle,
      credentialRef: "vault://unexpected",
    },
  };

  expect(() =>
    new OpenTofuController({
      store,
      runnerProfiles: [malformed] as never,
    }),
  ).toThrow("unknown key credentialRef");
  expect(await store.listRunnerProfiles()).toEqual([]);
});

test("controller rejects profile and global execution evidence authority conflicts", () => {
  const store = new InMemoryOpenTofuControlStore();
  const globalAuthority = {
    controllerArtifact: { digest: `sha256:${"a".repeat(64)}`, immutable: true },
    runnerArtifact: { digest: `sha256:${"b".repeat(64)}`, immutable: true },
    executorArtifact: { digest: `sha256:${"c".repeat(64)}`, immutable: true },
  } as const;
  const profileAuthority = {
    ...globalAuthority,
    executorArtifact: { digest: `sha256:${"d".repeat(64)}`, immutable: true },
  } as const;

  expect(() =>
    new OpenTofuController({
      store,
      runnerProfiles: [
        { ...SEEDS[0]!, executionEvidenceAuthority: profileAuthority },
      ],
      executionEvidenceAuthority: globalAuthority,
    }),
  ).toThrow("execution evidence authority conflicts");
});

test("controller accepts equal profile and global execution evidence authority", () => {
  const authority = {
    controllerArtifact: { digest: `sha256:${"a".repeat(64)}`, immutable: true },
    runnerArtifact: { digest: `sha256:${"b".repeat(64)}`, immutable: true },
    executorArtifact: { digest: `sha256:${"c".repeat(64)}`, immutable: true },
  } as const;

  expect(() =>
    new OpenTofuController({
      store: new InMemoryOpenTofuControlStore(),
      runnerProfiles: [
        { ...SEEDS[0]!, executionEvidenceAuthority: authority },
      ],
      executionEvidenceAuthority: authority,
    }),
  ).not.toThrow();
});

test("the same profile admits known and arbitrary provider sources", () => {
  const profile = resolveEnabledRunnerProfiles(SEEDS, undefined)[0]!;
  for (const providers of [
    ["registry.opentofu.org/cloudflare/cloudflare"],
    ["registry.opentofu.org/vercel/vercel"],
    ["registry.opentofu.org/okta/okta"],
    ["registry.example.com/acme/custom"],
  ]) {
    expect(
      evaluatePolicy({ profile, requiredProviders: providers, checkedAt: 123 }),
    ).toMatchObject({ status: "passed", reasons: [] });
  }
});

test("an explicit provider deny remains authoritative", () => {
  const profile = {
    ...resolveEnabledRunnerProfiles(SEEDS, undefined)[0]!,
    deniedProviders: ["registry.opentofu.org/okta/okta"],
  };
  const decision = evaluatePolicy({
    profile,
    requiredProviders: ["registry.opentofu.org/okta/okta"],
    checkedAt: 123,
  });
  expect(decision.status).toBe("blocked");
  expect(decision.reasons.join("\n")).toContain("is denied");
});

test("enabling a profile does not mutate its seed", () => {
  const candidate = {
    ...SEEDS[0]!,
    id: "candidate",
    lifecycle: { state: "candidate" } as const,
  };
  resolveEnabledRunnerProfiles([candidate], "candidate");
  expect(candidate.lifecycle.state).toBe("candidate");
  expect(candidate.labels).toBeUndefined();
});

test("reserved and unavailable profiles fail closed without label overrides", () => {
  const seed = SEEDS[0]!;
  expect(() =>
    resolveEnabledRunnerProfiles(
      [
        {
          ...seed,
          lifecycle: { state: "reserved", reason: "operator hold" },
        },
      ],
      seed.id,
    ),
  ).toThrow("reserved");
  expect(() =>
    resolveEnabledRunnerProfiles(
      [
        {
          ...seed,
          availability: { state: "unavailable", reason: "maintenance" },
          labels: { enabled: "true" },
        },
      ],
      seed.id,
    ),
  ).toThrow("maintenance");
});

test("labels cannot activate a candidate profile", () => {
  const profile = {
    ...SEEDS[0]!,
    lifecycle: { state: "candidate" } as const,
    labels: { enabled: "true", state: "active" },
  };
  const decision = evaluatePolicy({
    profile,
    requiredProviders: ["registry.example.com/acme/custom"],
    checkedAt: 123,
  });
  expect(decision.status).toBe("blocked");
  expect(decision.reasons.join("\n")).toContain("lifecycle is candidate");
});

test("a secret exposure policy the runner boundary cannot enforce fails closed", () => {
  const seed = SEEDS[0]!;
  const activate = (secretExposurePolicy: unknown) =>
    resolveEnabledRunnerProfiles(
      [
        {
          ...seed,
          secretExposurePolicy:
            secretExposurePolicy as typeof seed.secretExposurePolicy,
        },
      ],
      seed.id,
    );

  // An operator writing something stricter-sounding than the enforced set must
  // not get a profile that silently ignores it.
  expect(() =>
    activate({
      providerCredentials: "vault-only",
      tenantWorkerOperatorSecrets: "forbidden",
    }),
  ).toThrow("unenforceable secretExposurePolicy.providerCredentials");
  expect(() =>
    activate({
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "operator-audited",
    }),
  ).toThrow("unenforceable secretExposurePolicy.tenantWorkerOperatorSecrets");
  expect(() =>
    activate({
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: false,
    }),
  ).toThrow("cannot disable secretExposurePolicy.redactLogs");

  expect(
    activate({
      providerCredentials: "forbidden",
      tenantWorkerOperatorSecrets: "forbidden",
    })[0]?.secretExposurePolicy?.providerCredentials,
  ).toBe("forbidden");
});

test("a seeded profile without an executor cannot be offered as an install default", async () => {
  const offline = new OpenTofuController();
  expect(offline.defaultInstallRunnerAvailable("account")).toBe(false);
  expect((await offline.listRunnerProfiles("account")).runnerProfiles).toEqual([]);
  const runner = { plan: async () => { throw new Error("unused"); }, apply: async () => ({}) };
  expect(new OpenTofuController({ runner }).defaultInstallRunnerAvailable("account")).toBe(true);
  const owned = new OpenTofuController({ runner: { ...runner, customerOwnerAccountId: "owner" } });
  expect(owned.defaultInstallRunnerAvailable("other")).toBe(false);
  expect(owned.defaultInstallRunnerAvailable("owner")).toBe(true);
});

test("the default compute hint follows the execution owner and the exact billing workspace", () => {
  const runner = { plan: async () => { throw new Error("unused"); }, apply: async () => ({}) };
  expect(new OpenTofuController({ runner }).defaultInstallComputeProvider("owner", "ws")).toBeUndefined();
  const owned = new OpenTofuController({ runner: { ...runner, customerOwnerAccountId: "owner" } });
  expect(owned.defaultInstallComputeProvider("owner", "ws")).toBe("customer");
  expect(owned.defaultInstallComputeProvider("other", "ws")).toBeUndefined();
  const scoped = new OpenTofuController({
    runner, billingRunnerWorkspaceId: "paid", billingEnforcementRequired: true,
    showbackRater: NOOP_SHOWBACK_RATER, billingEnforcement: NOOP_BILLING_ENFORCEMENT,
    quotaPolicy: NOOP_QUOTA_POLICY,
  });
  expect(scoped.defaultInstallComputeProvider("owner", "paid")).toBe("operator");
  expect(scoped.defaultInstallComputeProvider("owner", "other")).toBeUndefined();
  const billed = new OpenTofuController({ runner: { ...runner, customerOwnerAccountId: "owner", computeProvider: "operator" } });
  expect(billed.defaultInstallComputeProvider("owner", "ws")).toBe("operator");
  expect(billed.defaultInstallComputeProvider("other", "ws")).toBeUndefined();
});

test("a trusted exact default Host presentation labels operator compute without changing OSS defaults", async () => {
  const runner = { plan: async () => { throw new Error("unused"); }, apply: async () => ({}) };
  const neutral = new OpenTofuController({ runner });
  expect(await neutral.listRunnerProfiles("account", "ws")).toMatchObject({
    runnerProfiles: [expect.objectContaining({ id: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID })],
  });
  expect((await neutral.listRunnerProfiles("account", "ws")).runnerConnectionNames).toBeUndefined();
  expect((await neutral.listRunnerProfiles("account", "ws")).operatorRunnerProfileIds).toBeUndefined();
  expect(neutral.defaultInstallComputeProvider("account", "ws")).toBeUndefined();

  const presentation = { profileId: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    connectionName: "Takoserver staging", computeProvider: "operator" as const };
  const hosted = new OpenTofuController({ runner, defaultRunnerPresentation: presentation });
  expect(await hosted.listRunnerProfiles("account", "ws")).toMatchObject({
    runnerConnectionNames: { [DEFAULT_OPENTOFU_RUNNER_PROFILE_ID]: "Takoserver staging" },
    operatorRunnerProfileIds: [DEFAULT_OPENTOFU_RUNNER_PROFILE_ID],
  });
  expect(hosted.defaultInstallComputeProvider("account", "ws")).toBe("operator");
  expect(() => new OpenTofuController({ runner, defaultRunnerPresentation: {
    ...presentation, executorId: "opentofu.another",
  } })).toThrow(/default executor/u);
  expect(() => new OpenTofuController({ runner, defaultRunnerPresentation: {
    ...presentation, computeProvider: "customer",
  } as never })).toThrow(/default executor/u);
});
