import { expect, test } from "bun:test";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import type {
  OpenTofuApplyJob,
  OpenTofuPlanJob,
  OpenTofuPlanResult,
  OpenTofuRunner,
} from "../../../../core/domains/deploy-control/mod.ts";
import { applyExpectedGuardFromPlanRun, OpenTofuController } from "../../../../core/domains/deploy-control/mod.ts";
import { D1AppOwnershipStore, InMemoryAppOwnershipStore, SqlAppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import { CapsuleApplyRunAdmissionConflictError, InMemoryOpenTofuControlStore,
  capsuleApplyRunAdmissionFence, type ApplyRun, type OpenTofuControlStore, type PlanRunInputs } from "../../../../core/domains/deploy-control/store.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import type { InitialInstallCreateScope, PlanResourceChange } from "@takosumi/internal/deploy-control-api";
import type { ShowbackRating } from "takosumi-contract/billing";
import type { InstallConfigLifecycleAction, SourceBuildConfig } from "takosumi-contract/install-configs";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { ActivityService } from "../../../../core/domains/activity/mod.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import { fakeProviderVault, FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE, FIXTURE_CLOUDFLARE_PROVIDER,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY, fixtureExecutionEvidence, seedCapsuleModel,
  seedProviderConnections } from "../../../helpers/deploy-control/model_fixture.ts";
import { initialInstallInputsMatchReview } from "../../../../core/domains/deploy-control/run-engine/prepared_plan_inputs.ts";
import { initialInstallBillingProvesZero } from "../../../../core/domains/deploy-control/run-engine/run_engine.ts";
import type { PlanRun } from "../../../../core/domains/deploy-control/store.ts";
import type { JsonValue } from "takosumi-contract";

const OWNER = "user_test";
const CAPSULE = "cap_0123456789abcdef";
const ATTEMPT = "gip_0123456789abcdef";
const PLAN = "plan_0123456789abcdef";
const TIME = "2026-06-06T00:00:00.000Z";
const PLAN_DIGEST = `sha256:${"a".repeat(64)}`;
const LOCK_DIGEST = `sha256:${"b".repeat(64)}`;
const SOURCE_COMMIT = "abcdef0123456789abcdef0123456789abcdef01";
const CONNECTION_ID = "conn_fixture_ws_install_cloudflare";
const CREATE_SCOPE: InitialInstallCreateScope & { sourceSnapshotId: string } = {
  runnerProfileId: "opentofu-default",
  sourceCommit: SOURCE_COMMIT,
  sourceSnapshotId: "snap_install",
  connectionId: CONNECTION_ID,
  allowedResources: [{ providerSource: FIXTURE_CLOUDFLARE_PROVIDER, type: "cloudflare_record" }],
  maxAdditions: 2,
};

test("initial install input allowlist rejects extra values, authority, commands, and prior state", async () => {
  const base: PlanRunInputs = { planRunId: PLAN, variables: {} };
  expect(await initialInstallInputsMatchReview(base)).toBe(true);
  const launch = {
    key: "launch", name: "app.launcher",
    spec: { type: "app.launcher", version: "1", document: {}, access: { visibility: "public" } },
  } as const;
  const screen = { installConfigId: "cfg_install", blueprints: [launch], blueprintsDigest: PLAN_DIGEST };
  expect(await initialInstallInputsMatchReview({
    ...base, moduleVariableMaterializationDigest: PLAN_DIGEST, interfaceMaterialization: screen,
  })).toBe(true);
  const granted = {
    ...launch, bindings: [{
      key: "read", subjectRef: { kind: "Capsule", id: "cap_other" }, permissions: ["read"], delivery: { type: "oauth2" },
    }],
  } as const;
  const rejected: readonly PlanRunInputs[] = [
    { ...base, interfaceMaterialization: { ...screen, blueprints: [launch, granted] } },
    { ...base, runtimeInputs: [{
      contract: "takosumi.dispatch-runtime-inputs/v1", variableName: "sensitive",
      providerInstance: "root:cloudflare", nonce: "n", names: ["token"], profileDigest: "sha256:x",
    }] },
    { ...base, privateRunFileSlots: [{ slot: "secrets" }] },
    { ...base, stateAdoption: {} as NonNullable<PlanRunInputs["stateAdoption"]> },
    { ...base, priorState: {} as NonNullable<PlanRunInputs["priorState"]> },
    { ...base, sourceBuild: { commands: [{ argv: ["build"] }], outputs: ["dist"] } },
    { ...base, lifecycleActions: [{} as InstallConfigLifecycleAction] },
  ];
  for (const inputs of rejected) {
    expect(await initialInstallInputsMatchReview(inputs)).toBe(false);
  }
});

test("bounded creation permits only the owner's workspace ui.open with no credential delivery", async () => {
  const binding = {
    key: "open", subjectRef: { kind: "Principal", id: OWNER },
    permissions: ["ui.open"], delivery: { type: "none" },
  } as const;
  const blueprint = {
    key: "launch", name: "app.launcher",
    spec: { type: "interface.ui.surface", version: "1", document: { launcher: true },
      access: { visibility: "workspace" } },
    bindings: [binding],
  } as const;
  const input = (value: unknown) => ({ planRunId: PLAN, variables: {}, interfaceMaterialization: {
    installConfigId: "cfg_install", blueprints: [value], blueprintsDigest: PLAN_DIGEST,
  } }) as PlanRunInputs;
  expect(await initialInstallInputsMatchReview(input(blueprint))).toBe(false);
  expect(await initialInstallInputsMatchReview(input(blueprint), OWNER)).toBe(true);
  for (const invalid of [
    { ...blueprint, bindings: [{ ...binding, subjectRef: { kind: "Principal", id: "other" } }] },
    { ...blueprint, bindings: [{ ...binding, permissions: ["ui.inspect"] }] },
    { ...blueprint, bindings: [{ ...binding, delivery: { type: "oauth2" } }] },
    { ...blueprint, spec: { ...blueprint.spec, access: { visibility: "public" } } },
    { ...blueprint, spec: { ...blueprint.spec, access: { visibility: "workspace", policyRef: "extra" } } },
  ]) expect(await initialInstallInputsMatchReview(input(invalid), OWNER)).toBe(false);
});

test("a reviewed MCP binding is specific to one installer, output and exact OAuth permission", async () => {
  const metadata = { name: "notes.mcp", title: "Notes" };
  const binding = { key: "installer", subjectRef: { kind: "Principal", id: OWNER },
    permissions: ["mcp.invoke"], delivery: { type: "oauth2" } };
  const spec = {
    type: "mcp.server", version: "2025-11-25",
    document: { transport: "streamable-http", display: { title: metadata.title } },
    inputs: { endpoint: { source: "capsule_output", outputName: "notes_service_address" } },
    access: { visibility: "workspace", resourceUriInput: "endpoint" },
  };
  const definition = { key: "mcp", name: metadata.name, spec };
  const blueprint = { ...definition, bindings: [binding] };
  const review = { definitionDigest: await stableJsonDigest(definition) };
  const input = (...blueprints: unknown[]) => ({ planRunId: PLAN, variables: {}, interfaceMaterialization: {
    installConfigId: "cfg_install", blueprints, blueprintsDigest: PLAN_DIGEST,
  } }) as PlanRunInputs;
  expect(await initialInstallInputsMatchReview(input(blueprint), OWNER, review)).toBe(true);
  expect(await initialInstallInputsMatchReview(input(blueprint), OWNER)).toBe(false);
  expect(await initialInstallInputsMatchReview(input(blueprint), "other", review)).toBe(false);
  expect(await initialInstallInputsMatchReview(input(blueprint), undefined, review)).toBe(false);
  expect(await initialInstallInputsMatchReview(input(blueprint), OWNER, { definitionDigest: "sha256:" + "f".repeat(64) })).toBe(false);
  expect(await initialInstallInputsMatchReview(input(blueprint, blueprint), OWNER, review)).toBe(false);
  const literal = { ...definition, spec: { ...spec, inputs: { endpoint: { source: "literal", value: "https://other.example" } } } };
  expect(await initialInstallInputsMatchReview(input({ ...literal, bindings: [binding] }), OWNER,
    { definitionDigest: await stableJsonDigest(literal) })).toBe(false);
  const renamed = { ...definition, spec: { ...spec, inputs: {
    endpoint: { ...spec.inputs.endpoint, outputName: "different_service_address" },
  } } };
  const changed = input({ ...renamed, bindings: [binding] });
  expect(await initialInstallInputsMatchReview(changed, OWNER, review)).toBe(false);
  expect(await initialInstallInputsMatchReview(changed, OWNER, { definitionDigest: await stableJsonDigest(renamed) })).toBe(true);
  expect(await initialInstallInputsMatchReview(input(), OWNER, review)).toBe(false);
  expect(await initialInstallInputsMatchReview({ planRunId: PLAN, variables: {} }, OWNER, review)).toBe(false);
  for (const invalid of [
    { ...blueprint, name: "other.mcp" }, { ...blueprint, key: "other" },
    { ...blueprint, spec: { ...spec, version: "next" } },
    { ...blueprint, spec: { ...spec, access: { ...spec.access, visibility: "public" } } },
    { ...blueprint, spec: { ...spec, access: { ...spec.access, policyRef: "extra" } } },
    { ...blueprint, spec: { ...spec, inputs: { endpoint: { source: "literal", value: "https://other.example" } } } },
    { ...blueprint, spec: { ...spec, inputs: { endpoint: { source: "output", outputName: "notes_service_address", outputType: "url" } } } },
    { ...blueprint, spec: { ...spec, inputs: { endpoint: { ...spec.inputs.endpoint, outputName: "other" } } } },
    { ...blueprint, bindings: [binding, binding] },
    ...[{ subjectRef: { kind: "Capsule", id: OWNER } }, { subjectRef: { kind: "Principal", id: "other" } },
      { subject: { source: "installing_principal" } }, { permissions: ["mcp.invoke", "other"] },
      { delivery: { type: "none" } }, { delivery: { type: "oauth2", audience: "other" } }]
      .map(change => ({ ...blueprint, bindings: [{ ...binding, ...change }] })),
  ]) expect(await initialInstallInputsMatchReview(input(invalid), OWNER, review)).toBe(false);
});

class InstallRunner implements OpenTofuRunner {
  planCalls = 0;
  applyCalls = 0;
  planResourceChanges: readonly PlanResourceChange[] | undefined = [];
  summary: OpenTofuPlanResult["summary"] = { add: 0, change: 0, destroy: 0 };
  async plan(_job: OpenTofuPlanJob): Promise<OpenTofuPlanResult> {
    this.planCalls += 1;
    return {
      planDigest: PLAN_DIGEST,
      planArtifact: { kind: "runner-local", ref: "runner-local://plan/tfplan", digest: PLAN_DIGEST,
        contentType: "application/vnd.opentofu.plan" },
      providerLockDigest: LOCK_DIGEST,
      sourceCommit: SOURCE_COMMIT,
      requiredProviders: [FIXTURE_CLOUDFLARE_PROVIDER],
      providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
      ...(this.summary ? { summary: this.summary } : {}),
      ...(this.planResourceChanges !== undefined ? { planResourceChanges: this.planResourceChanges } : {}),
    };
  }
  async apply(job: OpenTofuApplyJob) {
    this.applyCalls += 1;
    return {
      outputs: { launch_url: { sensitive: false, value: "https://app.example.com" } },
      stateDigest: `sha256:${"c".repeat(64)}`,
      rawOutputRef: job.rawOutputRef,
      providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
      executionEvidence: fixtureExecutionEvidence(job, "apply"),
    };
  }
  async destroy() { throw new Error("unexpected destroy"); }
  async sourceSync() { throw new Error("unexpected source sync"); }
}

async function fixture(options: {
  readonly changes?: readonly PlanResourceChange[] | null;
  readonly summary?: OpenTofuPlanResult["summary"] | null;
  readonly rating?: ShowbackRating;
  readonly showback?: boolean;
  readonly sourceBuild?: SourceBuildConfig;
  readonly lifecycleActions?: readonly InstallConfigLifecycleAction[];
  readonly authorizedCreate?: InitialInstallCreateScope & { readonly sourceSnapshotId: string };
} = {}, adapter: "memory" | "d1" | "postgres" = "memory") {
  const pg = adapter === "postgres" ? await PGliteSqlClient.create() : undefined;
  const d1 = adapter === "d1" ? new SqliteFakeD1() : undefined;
  const store: OpenTofuControlStore = pg ? new SqlOpenTofuControlStore({ client: pg })
    : d1 ? new CloudflareD1OpenTofuControlStore(d1) : new InMemoryOpenTofuControlStore();
  const ownership = pg ? new SqlAppOwnershipStore(pg, store)
    : d1 ? new D1AppOwnershipStore(d1, store) : new InMemoryAppOwnershipStore(store as InMemoryOpenTofuControlStore);
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_install", capsuleId: CAPSULE, sourceId: "src_install",
    snapshotId: "snap_install", installConfigId: "cfg_install", name: "app",
    installConfig: {
      ...(options.sourceBuild ? { sourceBuild: options.sourceBuild } : {}),
      ...(options.lifecycleActions ? {
        lifecycleActions: options.lifecycleActions,
        policy: { lifecycleActions: {
          allowedExecutors: ["operator"],
          allowedRunnerCapabilities: ["capsule.lifecycle.command.v1"],
        } },
      } : {}),
    },
  });
  expect(await ownership.initializeOwnershipIfMissing({
    capsuleId: CAPSULE, ownerAccountId: OWNER, ownershipEpoch: 3,
    managementState: "active", managementEpoch: 2, storageRoot: `apps/${CAPSULE}`,
  })).toBe(true);
  await seedProviderConnections(store, seeded.capsule);
  let id = 0;
  const newId = (prefix: string) => `${prefix}_test${String(++id).padStart(8, "0")}`;
  const sourcesService = new SourcesService({
    store, artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    now: () => new Date(TIME), newId, newHookSecret: () => "whk_secret",
    readCapsuleSourceFiles: () => Promise.resolve([{ path: "main.tf", text: `terraform {\n  required_providers {\n    cloudflare = { source = "cloudflare/cloudflare" }\n  }\n}\noutput "launch_url" { value = "https://app.example.com" }` }]),
  });
  const runner = new InstallRunner();
  runner.planResourceChanges = options.changes === null ? undefined : options.changes ?? [];
  if (options.summary !== undefined) runner.summary = options.summary ?? undefined;
  const createController = () => new OpenTofuController({
    store, appOwnership: ownership, vault: fakeProviderVault(), sourcesService, runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(), now: () => Date.parse(TIME),
    newId, executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    activity: new ActivityService({ store }),
    ...(options.showback ? {
      defaultBillingSettings: { mode: "showback" as const },
      showbackRater: {
        ratePlan: async () => options.rating ?? { ratingStatus: "unrated", usdMicros: 0 },
        rateUsage: async () => ({ ratingStatus: "unrated", usdMicros: 0 }),
      },
    } : {}),
  });
  const controller = createController();
  const start = () => controller.createCapsulePlan(CAPSULE, {
    actor: OWNER, actorOwnershipEpoch: 3,
  }, {
    requireInitialState: true, sourceSnapshotId: "snap_install", planRunId: PLAN,
    initialInstall: { attemptId: ATTEMPT, ownerAccountId: OWNER, ownershipEpoch: 3, managementEpoch: 2,
      ...(options.authorizedCreate ? { authorizedCreate: options.authorizedCreate } : {}) },
  });
  return { store, ownership, controller, createController, runner, start, close: async () => await pg?.close() };
}

const guardedScenarios: ReadonlyArray<{
  readonly name: string;
  readonly options: Parameters<typeof fixture>[0];
  readonly expectedApproval?: true;
}> = [
  { name: "positive rated price", options: { showback: true, rating: { ratingStatus: "rated", usdMicros: 1 } } },
  { name: "unrated price", options: { showback: true, rating: { ratingStatus: "unrated", usdMicros: 0 } } },
  { name: "unknown change list", options: { changes: null } },
  { name: "missing change totals", options: { summary: null } },
  { name: "incomplete change totals", options: { summary: { add: 0, destroy: 0 } } },
  { name: "contradictory change totals", options: { summary: { add: 1, change: 0, destroy: 0 } } },
  { name: "external resource creation", options: { summary: { add: 1, change: 0, destroy: 0 }, changes: [{ address: "cloudflare_record.app", type: "cloudflare_record", actions: ["create"] }] } },
  { name: "source-build command", options: { sourceBuild: { commands: [{ argv: ["bun", "run", "build"] }], outputs: ["dist"] } } },
  { name: "post-apply lifecycle command", options: { lifecycleActions: [{
    apiVersion: "takosumi.dev/v1alpha1", kind: "command", id: "activate", phase: "post_apply",
    executor: "operator", command: ["activate"], runnerCapability: "capsule.lifecycle.command.v1",
  }] } },
  { name: "delete and replace require approval", options: { changes: [{ address: "cloudflare_record.app", type: "cloudflare_record", actions: ["delete", "create"] }] }, expectedApproval: true },
];

for (const scenario of guardedScenarios) {
  test(`initial install does not background-apply with ${scenario.name}`, async () => {
    const { store, controller, runner, start } = await fixture(scenario.options);
    const response = await start();
    const saved = await store.getPlanRun(response.planRun.id);
    expect(saved?.status).toBe("succeeded");
    expect(saved?.requiresApproval).toBe(scenario.expectedApproval);
    expect(saved?.pendingAutoApplyRunId).toBeUndefined();
    expect(saved?.appliedApplyRunId).toBeUndefined();
    expect(runner.applyCalls).toBe(0);
    expect(await controller.getRun(response.planRun.id)).toMatchObject({
      backgroundInstall: "settled",
      ...(scenario.expectedApproval ? { status: "waiting_approval", requiresApproval: true } : {}),
    });
  });
}

test("initial install backgrounds only an exact empty/no-op plan at rated zero", async () => {
  const { store, controller, runner, start } = await fixture({
    showback: true,
    rating: { ratingStatus: "rated", usdMicros: 0 },
    changes: [{ address: "data.cloudflare_zone.primary", type: "cloudflare_zone", actions: ["no-op"] }],
  });
  const response = await start();
  const saved = await store.getPlanRun(response.planRun.id);
  expect(saved?.status).toBe("succeeded");
  expect(saved?.appliedApplyRunId).toBeString();
  expect(saved?.pendingAutoApplyRunId).toBeUndefined();
  expect(runner.applyCalls).toBe(1);
});

test("bounded first-install creation uses the existing single Apply reservation", async () => {
  const { store, runner, start } = await fixture({
    authorizedCreate: CREATE_SCOPE,
    summary: { add: 2, change: 0, destroy: 0 },
    changes: ["app", "domain"].map((name) => ({
      address: `cloudflare_record.${name}`, type: "cloudflare_record",
      providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"],
    })),
  });
  const response = await start();
  const saved = await store.getPlanRun(response.planRun.id);
  expect(saved?.appliedApplyRunId).toBeString();
  expect(saved?.pendingAutoApplyRunId).toBeUndefined();
  expect(runner.applyCalls).toBe(1);
});

for (const [name, scope, summary, changes] of [
  ["other source", { ...CREATE_SCOPE, sourceCommit: "f".repeat(40) }, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_record.app", type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"] }]],
  ["other connection", { ...CREATE_SCOPE, connectionId: "conn_other" }, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_record.app", type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"] }]],
  ["missing detail", CREATE_SCOPE, { add: 1, change: 0, destroy: 0 }, []],
  ["unlisted type", CREATE_SCOPE, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_worker.app", type: "cloudflare_worker", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"] }]],
  ["moved resource", CREATE_SCOPE, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_record.app", type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"], moved: true }]],
  ["imported resource", CREATE_SCOPE, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_record.app", type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"], importing: true }]],
  ["replacement", CREATE_SCOPE, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_record.app", type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["delete", "create"] }]],
  ["unverified detail", CREATE_SCOPE, { add: 1, change: 0, destroy: 0 },
    [{ address: "cloudflare_record.app", type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"], unverified: true }]],
  ["duplicate address", CREATE_SCOPE, { add: 2, change: 0, destroy: 0 },
    ["app", "app"].map((name) => ({ address: `cloudflare_record.${name}`, type: "cloudflare_record", providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"] }))],
] as const) {
  test(`bounded first-install creation refuses ${name}`, async () => {
    const { store, runner, start } = await fixture({ authorizedCreate: scope, summary, changes });
    if (name === "other source") {
      await expect(start()).rejects.toMatchObject({ code: "failed_precondition" });
    } else {
      const response = await start();
      expect((await store.getPlanRun(response.planRun.id))?.appliedApplyRunId).toBeUndefined();
    }
    expect(runner.applyCalls).toBe(0);
  });
}

for (const adapter of ["d1", "postgres"] as const) {
  for (const create of [false, true]) {
  test(`initial install rechecks owner epoch before using its reserved Apply (${adapter}, create=${create})`, async () => {
    const { store, ownership, controller, runner, start, close } = await fixture(create ? {
      authorizedCreate: CREATE_SCOPE,
      summary: { add: 1, change: 0, destroy: 0 },
      changes: [{ address: "cloudflare_record.app", type: "cloudflare_record",
        providerSource: FIXTURE_CLOUDFLARE_PROVIDER, actions: ["create"] }],
    } : { changes: [] }, adapter);
    const reached = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const transition = store.transitionRun.bind(store);
    store.transitionRun = async (input) => {
      const result = await transition(input);
      if (result.won && input.kind === "plan" && input.run.id === PLAN && input.run.status === "succeeded") {
        reached.resolve(input.run.id);
        await release.promise;
      }
      return result;
    };
    let operation: Promise<unknown> | undefined;
    try {
      operation = start();
      await reached.promise;
      expect(await ownership.putOwnership({
        capsuleId: CAPSULE, ownerAccountId: "user_new_owner", ownershipEpoch: 4,
        managementState: "active", managementEpoch: 2, storageRoot: `apps/${CAPSULE}`,
      }, 3)).toBe(true);
      release.resolve();
      await operation;
      const saved = await store.getPlanRun(PLAN);
      expect(saved?.appliedApplyRunId).toBeUndefined();
      expect(saved?.pendingAutoApplyRunId).toBeUndefined();
      expect(runner.applyCalls).toBe(0);
    } finally {
      release.resolve();
      await operation?.catch(() => undefined);
      await close();
    }
  });
  }
}

for (const extra of ["sourceBuild", "lifecycleActions"] as const) {
  test(`initial install re-delivery drops a reservation if prepared ${extra} cannot be proven`, async () => {
    const { store, controller, runner, start } = await fixture({ changes: [] });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transition = store.transitionRun.bind(store);
    store.transitionRun = async (input) => {
      const result = await transition(input);
      if (result.won && input.kind === "plan" && input.run.id === PLAN && input.run.status === "succeeded") {
        reached.resolve();
        await release.promise;
      }
      return result;
    };
    let operation: Promise<unknown> | undefined;
    try {
      operation = start();
      await reached.promise;
      const inputs = await store.getPlanRunInputs(PLAN);
      expect(inputs).toBeDefined();
      const changed: PlanRunInputs = extra === "sourceBuild"
        ? { ...inputs!, sourceBuild: { commands: [{ argv: ["bun", "run", "build"] }], outputs: ["dist"] } }
        : { ...inputs!, lifecycleActions: [{
            apiVersion: "takosumi.dev/v1alpha1", kind: "command", id: "activate", phase: "post_apply",
            executor: "operator", command: ["activate"], runnerCapability: "capsule.lifecycle.command.v1",
          }] };
      await store.putPlanRunInputs(changed);
      expect((await store.getPlanRun(PLAN))?.pendingAutoApplyRunId).toBeString();
      const redelivery = controller.dispatchQueuedRun({ action: "plan", workspaceId: "ws_install", runId: PLAN });
      release.resolve();
      await Promise.all([operation, redelivery]);
      const saved = await store.getPlanRun(PLAN);
      expect(saved?.pendingAutoApplyRunId).toBeUndefined();
      expect(saved?.appliedApplyRunId).toBeUndefined();
      expect(runner.applyCalls).toBe(0);
      expect(await controller.getRun(PLAN)).toMatchObject({ backgroundInstall: "settled" });
    } finally {
      release.resolve();
      await operation?.catch(() => undefined);
    }
  });
}

for (const adapter of ["d1", "postgres"] as const) {
  test(`initial install rejects a competing Apply and recovers one reservation across controllers (${adapter})`, async () => {
    const { store, createController, runner, start, close } = await fixture({ changes: [] }, adapter);
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transition = store.transitionRun.bind(store);
    let held = false;
    store.transitionRun = async (input) => {
      const result = await transition(input);
      if (!held && result.won && input.kind === "plan" && input.run.id === PLAN && input.run.status === "succeeded") {
        held = true;
        reached.resolve();
        await release.promise;
      }
      return result;
    };
    let operation: Promise<unknown> | undefined;
    try {
      operation = start();
      await reached.promise;
      const plan = await store.getPlanRun(PLAN);
      const capsule = await store.getCapsule(CAPSULE);
      const authority = await store.getRunManagementAuthority({ id: PLAN, workspaceId: "ws_install", kind: "plan" });
      expect(plan?.pendingAutoApplyRunId).toBeString();
      expect(plan && capsule && authority).toBeDefined();
      const competing: ApplyRun = {
        id: "apply_manual_race", planRunId: PLAN, createdBy: OWNER,
        workspaceId: "ws_install", capsuleId: CAPSULE, operation: "create",
        runnerProfileId: plan!.runnerProfileId, status: "queued",
        expected: applyExpectedGuardFromPlanRun(plan!),
        stateBackend: { kind: "operator-managed", ref: "state" },
        stateLock: { status: "pending", backendRef: "state" },
        auditEvents: [], createdAt: 1, updatedAt: 1,
      };
      await expect(store.beginApplyRun(
        competing, authority!, capsuleApplyRunAdmissionFence(capsule!, plan!.capsuleExecutionAuthorityEpoch!),
      )).rejects.toBeInstanceOf(CapsuleApplyRunAdmissionConflictError);
      expect(runner.applyCalls).toBe(0);
      // The transaction committed but its caller has not seen the reply.
      // Another consumer must recover that exact reservation, even when
      // the original consumer eventually resumes and delivery repeats.
      const message = { action: "plan", workspaceId: "ws_install", runId: PLAN } as const;
      await createController().dispatchQueuedRun(message);
      expect(runner.applyCalls).toBe(1);
      expect((await store.getPlanRun(PLAN))?.appliedApplyRunId).toBe(plan?.pendingAutoApplyRunId);
      release.resolve();
      await operation;
      await createController().dispatchQueuedRun(message);
      expect(runner.planCalls).toBe(1);
      expect(runner.applyCalls).toBe(1);
      expect((await store.getCapsule(CAPSULE))?.currentStateGeneration).toBe(1);
      expect((await store.getPlanRun(PLAN))?.pendingAutoApplyRunId).toBeUndefined();
    } finally {
      release.resolve();
      await operation?.catch(() => undefined);
      await close();
    }
  });
}

test("initialInstallBillingProvesZero rejects disabled-mode plans carrying ratingStatus or commercial extension", () => {
  const planWithBilling = (billing: Readonly<Record<string, JsonValue>>): PlanRun => ({
    id: PLAN,
    workspaceId: "ws_install",
    capsuleId: CAPSULE,
    createdBy: OWNER,
    operation: "create",
    runnerProfileId: "default",
    status: "succeeded",
    policy: { status: "passed", reasons: [] },
    auditEvents: [
      {
        id: "ae_policy_1",
        runId: PLAN,
        type: "plan.policy_evaluated",
        timestamp: Date.parse(TIME),
        data: { billing },
      },
    ],
    createdAt: Date.parse(TIME),
    updatedAt: Date.parse(TIME),
  });

  // Plain OSS disabled billing omits both ratingStatus and extension.
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "disabled",
        estimatedUsdMicros: 0,
        blocked: false,
        reasons: [],
      }),
    ),
  ).toBe(true);
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "disabled",
        estimatedUsdMicros: 0,
        blocked: false,
        reasons: [],
        extension: {},
      }),
    ),
  ).toBe(true);

  // Mandatory-enforcement host under disabled mode attaches ratingStatus and/or opaque extension:
  // must require human review instead of unattended initial-install auto-apply.
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "disabled",
        estimatedUsdMicros: 0,
        ratingStatus: "rated",
        blocked: false,
        reasons: [],
        extension: { enforcement: { reservationId: "res_hosted_1" } },
      }),
    ),
  ).toBe(false);
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "disabled",
        estimatedUsdMicros: 0,
        ratingStatus: "rated",
        blocked: false,
        reasons: [],
      }),
    ),
  ).toBe(false);
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "disabled",
        estimatedUsdMicros: 0,
        blocked: false,
        reasons: [],
        extension: { quota: { walletStatus: "active" } },
      }),
    ),
  ).toBe(false);
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "disabled",
        estimatedUsdMicros: 0,
        blocked: false,
        reasons: [],
        extension: null,
      }),
    ),
  ).toBe(false);

  // Showback mode rated zero remains eligible when unblocked.
  expect(
    initialInstallBillingProvesZero(
      planWithBilling({
        mode: "showback",
        ratingStatus: "rated",
        estimatedUsdMicros: 0,
        blocked: false,
        reasons: [],
      }),
    ),
  ).toBe(true);
});
