import { expect, test } from "bun:test";

import {
  TAKOSUMI_PRODUCT_CAPABILITIES_PATH,
  TAKOSUMI_WELL_KNOWN_PATH,
} from "../../contract/api-surface.ts";
import { createTakosumiService } from "../../core/bootstrap.ts";
import type { OpenTofuRunner } from "../../core/domains/deploy-control/mod.ts";
import { InMemoryOpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { createDefaultRunnerProfiles } from "../../core/domains/deploy-control/runner_profiles.ts";
import { seedCapsuleModel } from "../helpers/deploy-control/model_fixture.ts";

const ORIGIN = "https://takosumi.example.test";

function unusedRunner(): OpenTofuRunner {
  return {
    plan: () => Promise.reject(new Error("runner must not be dispatched")),
    apply: () => Promise.reject(new Error("runner must not be dispatched")),
    destroy: () => Promise.reject(new Error("runner must not be dispatched")),
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("service startup waits for configured runner profile persistence", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const started = deferred();
  const persist = deferred();
  const put = store.putRunnerProfile.bind(store);
  store.putRunnerProfile = async (profile) => {
    started.resolve();
    await persist.promise;
    await put(profile);
  };
  let settled = false;
  const startup = createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: store,
  }).finally(() => { settled = true; });
  try {
    await started.promise;
    await Bun.sleep(0);
    expect(settled).toBe(false);
  } finally {
    persist.resolve();
    await startup;
  }
  expect(await store.listRunnerProfiles()).toHaveLength(1);
});

test("service startup rejects a failed runner profile write", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const started = deferred();
  const persist = deferred();
  const failure = new Error("runner profile persistence refused");
  store.putRunnerProfile = async () => {
    started.resolve();
    await persist.promise;
  };
  type Outcome =
    | { status: "resolved"; service: Awaited<ReturnType<typeof createTakosumiService>> }
    | { status: "rejected"; error: unknown };
  let observed: Outcome | undefined;
  const startup = createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: store,
  }).then<Outcome, Outcome>(
    (service) => (observed = { status: "resolved", service }),
    (error) => (observed = { status: "rejected", error }),
  );
  await started.promise;
  await Bun.sleep(0);
  // Observe the old controller's pending seed before rejecting the gate, so
  // the regression does not leave a rejected promise in the shared test process.
  const oldSeed = observed?.status === "resolved"
    ? observed.service.operations.listRunnerProfiles().catch(() => {})
    : undefined;
  persist.reject(failure);
  const outcome = await startup;
  if (outcome.status === "resolved") {
    await (oldSeed ?? outcome.service.operations.listRunnerProfiles().catch(() => {}));
  }
  expect(outcome.status).toBe("rejected");
  if (outcome.status === "rejected") expect(outcome.error).toBe(failure);
});

async function discovery(
  runner: Pick<
    Parameters<typeof createTakosumiService>[0] & object,
    "opentofuRunner" | "opentofuRunnerExecutors"
  >,
) {
  const { app } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    ...runner,
  });
  const wellKnown = await app.request(`${ORIGIN}${TAKOSUMI_WELL_KNOWN_PATH}`);
  const capabilities = await app.request(
    `${ORIGIN}${TAKOSUMI_PRODUCT_CAPABILITIES_PATH}`,
  );
  expect(wellKnown.status).toBe(200);
  expect(capabilities.status).toBe(200);
  return {
    features: (await wellKnown.json()).features,
    adapters: (await capabilities.json()).adapters,
  };
}

test("discovery does not advertise an OpenTofu runner that is not configured", async () => {
  const { features, adapters } = await discovery({});
  expect(features.opentofu_runner).toBe(false);
  expect(adapters.opentofu).toBe(false);
  expect(features.stacks).toBe(true);
});

test("discovery advertises the OpenTofu runner when a default runner is configured", async () => {
  const { features, adapters } = await discovery({
    opentofuRunner: unusedRunner(),
  });
  expect(features.opentofu_runner).toBe(true);
  expect(adapters.opentofu).toBe(true);
});

test("service composition forwards only the explicit default Host presentation", async () => {
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api", runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuRunner: unusedRunner(),
    defaultRunnerPresentation: { profileId: "opentofu-default", executorId: "opentofu.default",
      connectionName: "Takoserver staging", computeProvider: "operator" },
    requireExplicitInstallRunnerSelection: true,
  });
  expect(operations.defaultInstallRunnerAvailable?.("account_1")).toBe(false);
  expect(await operations.listRunnerProfiles("account_1", "ws_1")).toMatchObject({
    runnerConnectionNames: { "opentofu-default": "Takoserver staging" },
    operatorRunnerProfileIds: ["opentofu-default"],
  });
  expect(operations.defaultInstallComputeProvider?.("account_1", "ws_1")).toBe("operator");
});

test("compatibility inspection uses the selected customer executor and a physical lease", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_selected_read", sourceId: "src_selected_read", capsuleId: "cap_selected_read",
    installConfigId: "cfg_selected_read", installConfig: { runnerId: "opentofu-customer" },
  });
  expect(store.setCapsuleOwnership({ capsuleId: seeded.capsule.id, ownerAccountId: "account_1",
    ownershipEpoch: 1, managementState: "active", managementEpoch: 0,
    storageRoot: `apps/${seeded.capsule.id}` })).toBe(true);
  const base = createDefaultRunnerProfiles(1_000)[0]!;
  const customerProfile = { ...base, id: "opentofu-customer", name: "Customer Runner",
    executorId: "opentofu.customer", stateBackend: { kind: "operator-managed" as const,
      ref: "state://takosumi/customer", lock: { kind: "operator" as const, ref: "lock://takosumi/customer" } } };
  let defaultReads = 0;
  let customerReads = 0;
  const defaultRunner = { ...unusedRunner(), readCapsuleSourceFiles: async () => {
    defaultReads += 1; return [{ path: "main.tf", text: "terraform {}" }];
  } };
  const customerRunner = { ...unusedRunner(), sourceSync: async () => { throw new Error("not used"); },
    readCapsuleSourceFiles: async (_job: unknown, control?: { runLease?: { leaseToken: string } }) => {
      customerReads += 1;
      expect(control?.runLease?.leaseToken).toMatch(/^[0-9a-f]{32}$/u);
      return [{ path: "main.tf", text: "terraform {}" }];
    } };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined, role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" }, opentofuControlStore: store,
    opentofuRunner: defaultRunner, opentofuRunnerExecutors: new Map([["opentofu.customer", customerRunner]]),
    runnerProfiles: [base, customerProfile],
  });
  const response = await operations.createSourceCompatibilityCheck(seeded.source.id,
    { sourceSnapshotId: seeded.snapshot.id, capsuleId: seeded.capsule.id }, { kind: "fresh" });
  expect(response.run.status).toBe("succeeded");
  expect(customerReads).toBe(1);
  expect(defaultReads).toBe(0);
  await expect(operations.readSourceSnapshotFiles(seeded.snapshot.id)).rejects.toMatchObject({
    details: { reason: "runner_profile_unavailable" },
  });
  expect(defaultReads).toBe(0);
});

test("a paid host can require a saved execution choice without hiding the configured profile", async () => {
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuRunner: unusedRunner(),
    requireExplicitInstallRunnerSelection: true,
  });
  expect(operations.defaultInstallRunnerAvailable?.("account_1")).toBe(false);
  expect((await operations.listRunnerProfiles?.("account_1")).runnerProfiles.map((profile) => profile.id))
    .toContain("opentofu-default");
});

test("discovery advertises the OpenTofu runner when only an executor is registered", async () => {
  const { features, adapters } = await discovery({
    opentofuRunnerExecutors: new Map([["opentofu.custom", unusedRunner()]]),
  });
  expect(features.opentofu_runner).toBe(true);
  expect(adapters.opentofu).toBe(true);
});
