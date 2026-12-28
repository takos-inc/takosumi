import { expect, spyOn, test } from "bun:test";
import { createDefaultRunnerProfiles } from "../../../../core/domains/deploy-control/runner_profiles.ts";

import {
  OpenTofuController,
  createConnectionRunner,
  type ConnectionRunnerHost,
  type OpenTofuPlanJob,
  type OpenTofuRunner,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  type PlanRunInputs,
} from "../../../../core/domains/deploy-control/store.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import { RunEnvResolver } from "../../../../core/domains/deploy-control/run_env_resolver.ts";
import { RunVerificationService } from "../../../../core/domains/deploy-control/run_verification.ts";
import type { CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import type { OpenTofuPlanArtifact, PlanRun } from "@takosumi/internal/deploy-control-api";
import {
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fakeProviderVault,
  seedCapsuleModel,
} from "../../../helpers/deploy-control/model_fixture.ts";

const PLAN_DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const PLAN_ARTIFACT: OpenTofuPlanArtifact = {
  kind: "runner-local",
  ref: "runner-local://plan/queued-compatibility-claim",
  digest: PLAN_DIGEST,
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((next) => {
      resolve = next;
    }),
    resolve(value: T) {
      resolve(value);
    },
  };
}

/**
 * Pauses exactly the existing report read used by the queued-plan preclaim.
 * This creates a deterministic window for a competing durable transition.
 */
class CompatibilityReadPauseStore extends InMemoryOpenTofuControlStore {
  private pauseReportId: string | undefined;
  private pauseNextRead = false;
  private reportReadCount = 0;
  private reportReadPauseAt = 1;
  private reportReadFailure: Error | undefined;
  private readCaptured = deferred<void>();
  private releaseRead = deferred<void>();
  private pausePlanInputsId: string | undefined;
  private pausePlanInputsRead = false;
  private planInputsFailure: Error | undefined;
  private planInputsReadCaptured = deferred<void>();
  private planInputsReleaseGate = deferred<void>();
  readonly planWrites: PlanRun[] = [];
  readonly inputDeletes: string[] = [];
  failInputDeletion = false;
  afterPlanRead: (() => Promise<void>) | undefined;

  override async getPlanRun(id: string): Promise<PlanRun | undefined> {
    const run = await super.getPlanRun(id);
    const afterRead = this.afterPlanRead;
    this.afterPlanRead = undefined;
    await afterRead?.();
    return run;
  }

  override async deletePlanRunInputs(id: string): Promise<void> {
    this.inputDeletes.push(id);
    if (this.failInputDeletion) throw new Error("injected input cleanup failure");
    await super.deletePlanRunInputs(id);
  }

  armCompatibilityReadPause(
    reportId: string,
    options: {
      readonly failure?: "ensure" | "verification";
    } = {},
  ): void {
    this.pauseReportId = reportId;
    this.pauseNextRead = true;
    this.reportReadCount = 0;
    this.reportReadPauseAt = options.failure === "verification" ? 2 : 1;
    this.reportReadFailure = options.failure
      ? new Error(`injected ${options.failure} compatibility report failure`)
      : undefined;
    this.readCaptured = deferred<void>();
    this.releaseRead = deferred<void>();
  }

  waitForCompatibilityRead(): Promise<void> {
    return this.readCaptured.promise;
  }

  releaseCompatibilityRead(): void {
    this.releaseRead.resolve();
  }

  armPlanInputsFailure(planRunId: string): void {
    this.pausePlanInputsId = planRunId;
    this.pausePlanInputsRead = true;
    this.planInputsFailure = new Error("injected prepared-inputs read failure");
    this.planInputsReadCaptured = deferred<void>();
    this.planInputsReleaseGate = deferred<void>();
  }

  waitForPlanInputsRead(): Promise<void> {
    return this.planInputsReadCaptured.promise;
  }

  releasePlanInputsRead(): void {
    this.planInputsReleaseGate.resolve();
  }

  override async getPlanRunInputs(
    planRunId: string,
  ): Promise<PlanRunInputs | undefined> {
    const inputs = await super.getPlanRunInputs(planRunId);
    if (this.pausePlanInputsRead && planRunId === this.pausePlanInputsId) {
      this.pausePlanInputsRead = false;
      this.planInputsReadCaptured.resolve();
      await this.planInputsReleaseGate.promise;
      throw this.planInputsFailure;
    }
    return inputs;
  }

  override async getCapsuleCompatibilityReport(
    id: string,
  ): Promise<CapsuleCompatibilityReport | undefined> {
    const report = await super.getCapsuleCompatibilityReport(id);
    if (id === this.pauseReportId) this.reportReadCount += 1;
    if (
      this.pauseNextRead &&
      id === this.pauseReportId &&
      this.reportReadCount === this.reportReadPauseAt
    ) {
      this.pauseNextRead = false;
      this.readCaptured.resolve();
      await this.releaseRead.promise;
      if (this.reportReadFailure) throw this.reportReadFailure;
    }
    return report;
  }

  override async putPlanRun(run: PlanRun): Promise<PlanRun> {
    this.planWrites.push(run);
    return await super.putPlanRun(run);
  }
}

interface QueuedPlanFixture {
  readonly store: CompatibilityReadPauseStore;
  readonly planRun: PlanRun;
  readonly planInputs: PlanRunInputs;
  readonly report: CapsuleCompatibilityReport;
  readonly runner: RecordingRunner;
  readonly controller: OpenTofuController;
  readonly clock: { value: number };
}

interface RecordingRunner extends OpenTofuRunner {
  readonly planJobs: OpenTofuPlanJob[];
  onPlan?: () => Promise<void>;
}

function recordingRunner(): RecordingRunner {
  const planJobs: OpenTofuPlanJob[] = [];
  const runner: RecordingRunner = {
    planJobs,
    plan: async (job) => {
      planJobs.push(job);
      await runner.onPlan?.();
      return {
        planDigest: PLAN_DIGEST,
        planArtifact: PLAN_ARTIFACT,
        requiredProviders: [],
        providerInstallation: [],
      };
    },
    apply: async () => ({}),
  };
  return runner;
}

function newIdFactory(): (prefix: string) => string {
  let next = 0;
  return (prefix) => `${prefix}_${String(++next).padStart(4, "0")}`;
}

function controllerFor(
  store: CompatibilityReadPauseStore,
  runner: RecordingRunner,
  clock: { value: number },
  sourcesService?: SourcesService,
): OpenTofuController {
  return new OpenTofuController({
    store,
    runner,
    ...(sourcesService ? { sourcesService } : {}),
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: () => clock.value,
    newId: newIdFactory(),
    enqueueRun: () => Promise.resolve(),
  });
}

function readyCompatibilityReport(
  seeded: Awaited<ReturnType<typeof seedCapsuleModel>>,
): CapsuleCompatibilityReport {
  return {
    id: "caprep_queued_plan_claim",
    sourceId: seeded.source.id,
    capsuleId: seeded.capsule.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    providerPackages: [],
    rootProviderRequirements: [],
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-09-14T00:00:00.000Z",
  };
}

async function createQueuedPlanFixture(): Promise<QueuedPlanFixture> {
  const store = new CompatibilityReadPauseStore();
  const runner = recordingRunner();
  const clock = { value: 1 };
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_queued_plan_claim",
    sourceId: "src_queued_plan_claim",
    snapshotId: "snap_queued_plan_claim",
    installConfigId: "cfg_queued_plan_claim",
    capsuleId: "cap_queued_plan_claim",
    environment: "preview",
    requiredProviders: [],
  });

  // Create the admitted queued Plan before a compatibility pointer exists.
  // The persisted row is therefore valid but intentionally has no reportId.
  const creatingController = controllerFor(store, runner, clock);
  const created = await creatingController.createCapsulePlan(
    seeded.capsule.id,
  );
  const planRun = await store.getPlanRun(created.planRun.id);
  if (!planRun) throw new Error("queued Plan fixture was not persisted");
  if (planRun.compatibilityReportId !== undefined) {
    throw new Error("queued Plan fixture unexpectedly already has reportId");
  }
  const planInputs = await store.getPlanRunInputs(planRun.id);
  if (!planInputs) throw new Error("queued Plan fixture inputs are missing");

  const report = readyCompatibilityReport(seeded);
  await store.putCapsuleCompatibilityReport(report);
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: report.id,
    compatibilityStatus: "ready",
  });

  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-09-14T00:00:00.000Z"),
    newId: newIdFactory(),
    readCapsuleSourceFiles: () => {
      throw new Error("matching CompatibilityReport should avoid source reads");
    },
  });
  const controller = controllerFor(store, runner, clock, sourcesService);

  return {
    store,
    planRun,
    planInputs,
    report,
    runner,
    controller,
    clock,
  };
}

async function duringCompatibilityRead(
  fixture: QueuedPlanFixture,
  compete: () => Promise<void>,
): Promise<PlanRun | undefined> {
  fixture.store.armCompatibilityReadPause(fixture.report.id);
  return await duringPreclaimPause(fixture, compete, {
    wait: fixture.store.waitForCompatibilityRead(),
    release: () => fixture.store.releaseCompatibilityRead(),
  });
}

async function duringPreparedInputsFailure(
  fixture: QueuedPlanFixture,
  compete: () => Promise<void>,
): Promise<PlanRun | undefined> {
  fixture.store.armPlanInputsFailure(fixture.planRun.id);
  return await duringPreclaimPause(fixture, compete, {
    wait: fixture.store.waitForPlanInputsRead(),
    release: () => fixture.store.releasePlanInputsRead(),
  });
}

async function duringCompatibilityFailure(
  fixture: QueuedPlanFixture,
  phase: "ensure" | "verification",
  compete: () => Promise<void>,
): Promise<PlanRun | undefined> {
  fixture.store.armCompatibilityReadPause(fixture.report.id, { failure: phase });
  return await duringPreclaimPause(fixture, compete, {
    wait: fixture.store.waitForCompatibilityRead(),
    release: () => fixture.store.releaseCompatibilityRead(),
  });
}

async function claimQueuedSibling(
  fixture: QueuedPlanFixture,
  leaseToken: string,
): Promise<PlanRun> {
  const current = await fixture.store.getPlanRun(fixture.planRun.id);
  if (!current) throw new Error("queued Plan fixture disappeared");
  const heartbeatAt = 2;
  const claimed = await fixture.store.transitionRun({
    id: current.id,
    kind: "plan",
    expectFrom: ["queued"],
    setLeaseToken: leaseToken,
    heartbeatAt,
    run: {
      ...current,
      status: "running",
      startedAt: heartbeatAt,
      heartbeatAt,
      updatedAt: heartbeatAt,
    },
  });
  if (!claimed.won) throw new Error("sibling Plan claim fixture lost");
  const winner = await fixture.store.getPlanRun(current.id);
  if (!winner) throw new Error("sibling Plan claim fixture disappeared");
  return winner;
}

async function renewPlanHeartbeat(
  fixture: QueuedPlanFixture,
  run: PlanRun,
  leaseToken: string,
): Promise<PlanRun> {
  if (run.status !== "running") {
    throw new Error("heartbeat fixture requires a running Plan");
  }
  const heartbeatAt = (run.heartbeatAt ?? 0) + 1;
  const renewed = await fixture.store.transitionRun({
    id: run.id,
    kind: "plan",
    expectFrom: ["running"],
    expectLeaseToken: leaseToken,
    expectHeartbeatAt: run.heartbeatAt ?? null,
    heartbeatAt,
    run: { ...run, heartbeatAt, updatedAt: heartbeatAt },
  });
  if (!renewed.won) throw new Error("sibling Plan heartbeat renewal lost");
  const current = await fixture.store.getPlanRun(run.id);
  if (!current) throw new Error("renewed Plan fixture disappeared");
  return current;
}

async function duringPreclaimPause(
  fixture: QueuedPlanFixture,
  compete: () => Promise<void>,
  gate: { readonly wait: Promise<void>; readonly release: () => void },
): Promise<PlanRun | undefined> {
  const attempt = fixture.controller.runQueuedPlan(fixture.planRun.id);
  try {
    await Promise.race([
      gate.wait,
      attempt.then(() => { throw new Error("consumer completed before report read"); }),
    ]);
    await compete();
  } finally {
    gate.release();
    await attempt;
  }
  return await attempt;
}

test("queued Plan compatibility preclaim cannot overwrite a draining Workspace row", async () => {
  const fixture = await createQueuedPlanFixture();
  const result = await duringCompatibilityRead(fixture, async () => {
    const management = await fixture.store.getWorkspaceManagement(fixture.planRun.workspaceId);
    if (!management) throw new Error("Workspace management fixture is missing");
    const drained = await fixture.store.beginWorkspaceDraining(fixture.planRun.workspaceId, {
      workspaceId: fixture.planRun.workspaceId,
      managementState: "active",
      managementEpoch: management.managementEpoch,
    });
    expect(drained.status).toBe("started");
  });

  expect(result?.status).toBe("queued");
  expect(result?.compatibilityReportId).toBeUndefined();
  expect(fixture.runner.planJobs).toHaveLength(0);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(
    fixture.planRun,
  );
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(
    fixture.planInputs,
  );
});

test("queued Plan compatibility preclaim cannot resurrect a cancelled Plan", async () => {
  const fixture = await createQueuedPlanFixture();
  let winner: PlanRun | undefined;
  const result = await duringCompatibilityRead(fixture, async () => {
    await fixture.controller.cancelRun(fixture.planRun.id);
    winner = await fixture.store.getPlanRun(fixture.planRun.id);
    expect(winner?.status).toBe("cancelled");
  });
  expect(result).toEqual(winner);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toBeUndefined();
  expect(fixture.runner.planJobs).toHaveLength(0);
});

test("queued Plan compatibility preclaim preserves a sibling running claim", async () => {
  const fixture = await createQueuedPlanFixture();
  let winner: PlanRun | undefined;
  const result = await duringCompatibilityRead(fixture, async () => {
    const claimed = await fixture.store.transitionRun({
      id: fixture.planRun.id, kind: "plan", expectFrom: ["queued"],
      setLeaseToken: "sibling-lease",
      run: { ...fixture.planRun, status: "running", startedAt: 2, heartbeatAt: 2, updatedAt: 2 },
    });
    expect(claimed.won).toBe(true);
    winner = await fixture.store.getPlanRun(fixture.planRun.id);
  });
  expect(result).toEqual(winner);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(fixture.planInputs);
  expect(fixture.runner.planJobs).toHaveLength(0);
});

test("stale Plan compatibility preclaim cannot erase a renewed heartbeat", async () => {
  const fixture = await createQueuedPlanFixture();
  const claimed = await fixture.store.transitionRun({
    id: fixture.planRun.id, kind: "plan", expectFrom: ["queued"],
    setLeaseToken: "original-lease",
    run: { ...fixture.planRun, status: "running", startedAt: 1, heartbeatAt: 1, updatedAt: 1 },
  });
  expect(claimed.won).toBe(true);
  fixture.clock.value = 1_000_000;
  let winner: PlanRun | undefined;
  const result = await duringCompatibilityRead(fixture, async () => {
    const running = await fixture.store.getPlanRun(fixture.planRun.id);
    if (!running) throw new Error("running Plan fixture is missing");
    const renewed = await fixture.store.transitionRun({
      id: running.id, kind: "plan", expectFrom: ["running"],
      expectLeaseToken: "original-lease",
      run: { ...running, heartbeatAt: fixture.clock.value, updatedAt: fixture.clock.value },
    });
    expect(renewed.won).toBe(true);
    winner = await fixture.store.getPlanRun(running.id);
  });
  expect(result).toEqual(winner);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(fixture.planInputs);
  expect(fixture.runner.planJobs).toHaveLength(0);
});

test("active queued Plan compatibility preclaim persists its report through the running claim", async () => {
  const fixture = await createQueuedPlanFixture();
  fixture.store.planWrites.length = 0;

  const result = await fixture.controller.runQueuedPlan(fixture.planRun.id);

  expect(result?.status).toBe("succeeded");
  expect(result?.compatibilityReportId).toBe(fixture.report.id);
  expect(
    (await fixture.store.getPlanRun(fixture.planRun.id))?.compatibilityReportId,
  ).toBe(fixture.report.id);
  expect(fixture.runner.planJobs).toHaveLength(1);
  expect(
    fixture.store.planWrites.filter(
      (run) => run.status === "queued" && run.compatibilityReportId,
    ),
  ).toHaveLength(0);
});

test("successful Plan Core timing diagnostic partitions delayed preclaim, claim, resolution, dispatch, renewal, and runner", async () => {
  const fixture = await createQueuedPlanFixture();
  const getPlanRun = fixture.store.getPlanRun.bind(fixture.store);
  let delayFirstRunRead = true;
  const planReadSpy = spyOn(fixture.store, "getPlanRun").mockImplementation(
    async (id) => {
      if (delayFirstRunRead) {
        delayFirstRunRead = false;
        await Bun.sleep(65);
      }
      return await getPlanRun(id);
    },
  );
  const transitionRun = fixture.store.transitionRun.bind(fixture.store);
  const resolveRunEnvironment = RunEnvResolver.prototype.resolveRunEnvironment;
  const executionDispatch = RunVerificationService.prototype.executionDispatch;
  const transitionSpy = spyOn(fixture.store, "transitionRun").mockImplementation(
    async (input) => {
      if (input.kind === "plan" && input.setLeaseToken) await Bun.sleep(25);
      if (
        input.kind === "plan" &&
        input.run.status === "running" &&
        input.expectLeaseToken &&
        !input.setLeaseToken
      ) await Bun.sleep(25);
      return await transitionRun(input);
    },
  );
  const environmentSpy = spyOn(
    RunEnvResolver.prototype,
    "resolveRunEnvironment",
  ).mockImplementation(async function (this: RunEnvResolver, input) {
    await Bun.sleep(35);
    return await resolveRunEnvironment.call(this, input);
  });
  const dispatchSpy = spyOn(
    RunVerificationService.prototype,
    "executionDispatch",
  ).mockImplementation(async function (this: RunVerificationService, ...args) {
    await Bun.sleep(45);
    return await executionDispatch.apply(this, args);
  });
  fixture.runner.onPlan = async () => { await Bun.sleep(55); };

  try {
    const result = await fixture.controller.runQueuedPlan(fixture.planRun.id);
    expect(result?.status).toBe("succeeded");
    const timing = result?.diagnostics?.find(
      (diagnostic) => diagnostic.code === "core_plan_elapsed_timings",
    );
    expect(timing).toMatchObject({
      severity: "info",
      message: "core Plan elapsed timings (ms)",
    });
    const detail = JSON.parse(timing?.detail ?? "null") as Record<string, number>;
    expect(Object.keys(detail).sort()).toEqual([
      "brokerBindingResolutionMs",
      "brokerPrePolicyMs",
      "brokerRuntimeInputsMs",
      "claimMs",
      "credentialMintMs",
      "credentialValidationMs",
      "dispatchPreparationMs",
      "postMintPolicyAuditMs",
      "preClaimPreparationMs",
      "providerBindingResolutionMs",
      "renewalOutsideRunnerMs",
      "resolveRunEnvironmentMs",
      "runnerPlanMs",
      "vaultMintMs",
    ]);
    expect(Object.values(detail).every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
    )).toBe(true);
    expect(detail.preClaimPreparationMs).toBeGreaterThanOrEqual(60);
    expect(detail.claimMs).toBeGreaterThanOrEqual(20);
    expect(detail.resolveRunEnvironmentMs).toBeGreaterThanOrEqual(30);
    expect(detail.providerBindingResolutionMs).toBeGreaterThanOrEqual(0);
    expect(detail.credentialMintMs).toBeGreaterThanOrEqual(0);
    expect(detail.brokerBindingResolutionMs).toBeGreaterThanOrEqual(0);
    expect(detail.brokerPrePolicyMs).toBeGreaterThanOrEqual(0);
    expect(detail.brokerRuntimeInputsMs).toBeGreaterThanOrEqual(0);
    expect(detail.vaultMintMs).toBeGreaterThanOrEqual(0);
    expect(detail.credentialValidationMs).toBeGreaterThanOrEqual(0);
    expect(detail.postMintPolicyAuditMs).toBeGreaterThanOrEqual(0);
    expect(detail.dispatchPreparationMs).toBeGreaterThanOrEqual(40);
    expect(detail.renewalOutsideRunnerMs).toBeGreaterThanOrEqual(40);
    expect(detail.runnerPlanMs).toBeGreaterThanOrEqual(50);
    expect(JSON.stringify(timing)).not.toContain("runner-local://");
    expect((await fixture.store.getPlanRun(result!.id))?.diagnostics).toContainEqual(timing);
  } finally {
    planReadSpy.mockRestore();
    transitionSpy.mockRestore();
    environmentSpy.mockRestore();
    dispatchSpy.mockRestore();
  }
});

test("destroy Plan does not add Core timing diagnostic", async () => {
  const fixture = await createQueuedPlanFixture();
  await fixture.store.putPlanRun({ ...fixture.planRun, operation: "destroy" });
  const result = await fixture.controller.runQueuedPlan(fixture.planRun.id);
  expect(result?.status).toBe("waiting_approval");
  expect(result?.diagnostics?.some(
    (diagnostic) => diagnostic.code === "core_plan_elapsed_timings",
  )).toBeFalsy();
});

type PreclaimFailurePhase =
  | "prepared-inputs"
  | "compatibility-ensure"
  | "compatibility-verification";

async function duringPreclaimFailure(
  fixture: QueuedPlanFixture,
  phase: PreclaimFailurePhase,
  compete: () => Promise<void>,
): Promise<PlanRun | undefined> {
  if (phase === "prepared-inputs") {
    return await duringPreparedInputsFailure(fixture, compete);
  }
  return await duringCompatibilityFailure(
    fixture,
    phase === "compatibility-ensure" ? "ensure" : "verification",
    compete,
  );
}

for (const phase of [
  "prepared-inputs", "compatibility-ensure", "compatibility-verification",
] as const) {
  test(`${phase} error cannot clobber a sibling Plan claim or delete its inputs`, async () => {
    const fixture = await createQueuedPlanFixture();
    let winner: PlanRun | undefined;
    const result = await duringPreclaimFailure(fixture, phase, async () => {
      winner = await claimQueuedSibling(fixture, `sibling-${phase}`);
    });

    expect(winner?.status, phase).toBe("running");
    expect(result, phase).toEqual(winner);
    expect(await fixture.store.getPlanRun(fixture.planRun.id), phase).toEqual(
      winner,
    );
    expect(
      await fixture.store.getPlanRunInputs(fixture.planRun.id),
      phase,
    ).toEqual(fixture.planInputs);
    expect(fixture.runner.planJobs, phase).toHaveLength(0);

    const renewed = await renewPlanHeartbeat(
      fixture,
      winner!,
      `sibling-${phase}`,
    );
    expect(renewed.heartbeatAt, phase).toBe(
      (winner!.heartbeatAt ?? 0) + 1,
    );
  });
}

test("a preclaim error cannot clobber a sibling heartbeat renewal on a stale Plan", async () => {
  const fixture = await createQueuedPlanFixture();
  const claimed = await fixture.store.transitionRun({
    id: fixture.planRun.id,
    kind: "plan",
    expectFrom: ["queued"],
    setLeaseToken: "original-lease",
    heartbeatAt: 1,
    run: {
      ...fixture.planRun,
      status: "running",
      startedAt: 1,
      heartbeatAt: 1,
      updatedAt: 1,
    },
  });
  expect(claimed.won).toBe(true);
  fixture.clock.value = 1_000_000;

  let winner: PlanRun | undefined;
  const result = await duringCompatibilityFailure(
    fixture,
    "ensure",
    async () => {
      const running = await fixture.store.getPlanRun(fixture.planRun.id);
      if (!running) throw new Error("stale Plan fixture disappeared");
      const renewed = await fixture.store.transitionRun({
        id: running.id,
        kind: "plan",
        expectFrom: ["running"],
        expectLeaseToken: "original-lease",
        expectHeartbeatAt: running.heartbeatAt ?? null,
        heartbeatAt: fixture.clock.value,
        run: {
          ...running,
          heartbeatAt: fixture.clock.value,
          updatedAt: fixture.clock.value,
        },
      });
      expect(renewed.won).toBe(true);
      winner = await fixture.store.getPlanRun(running.id);
    },
  );

  expect(winner?.status).toBe("running");
  expect(result).toEqual(winner);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(
    fixture.planInputs,
  );
  expect(fixture.runner.planJobs).toHaveLength(0);

  const renewed = await renewPlanHeartbeat(
    fixture,
    winner!,
    "original-lease",
  );
  expect(renewed.heartbeatAt).toBe(fixture.clock.value + 1);
});

test("a preclaim error during Workspace drain leaves the queued Plan untouched", async () => {
  const fixture = await createQueuedPlanFixture();
  const result = await duringCompatibilityFailure(
    fixture,
    "ensure",
    async () => {
      const management = await fixture.store.getWorkspaceManagement(
        fixture.planRun.workspaceId,
      );
      if (!management) throw new Error("Workspace management fixture is missing");
      const drained = await fixture.store.beginWorkspaceDraining(
        fixture.planRun.workspaceId,
        {
          workspaceId: fixture.planRun.workspaceId,
          managementState: "active",
          managementEpoch: management.managementEpoch,
        },
      );
      expect(drained.status).toBe("started");
    },
  );

  expect(result?.status).toBe("queued");
  expect(result?.compatibilityReportId).toBeUndefined();
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(
    fixture.planRun,
  );
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(
    fixture.planInputs,
  );
  expect(fixture.runner.planJobs).toHaveLength(0);
});

test("a preclaim error after cancellation keeps the cancelled Plan terminal", async () => {
  const fixture = await createQueuedPlanFixture();
  let cancelled: PlanRun | undefined;
  const result = await duringCompatibilityFailure(
    fixture,
    "ensure",
    async () => {
      await fixture.controller.cancelRun(fixture.planRun.id);
      cancelled = await fixture.store.getPlanRun(fixture.planRun.id);
      expect(cancelled?.status).toBe("cancelled");
    },
  );

  expect(result).toEqual(cancelled);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(cancelled);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toBeUndefined();
  expect(fixture.store.inputDeletes).toEqual([fixture.planRun.id]);
  expect(fixture.runner.planJobs).toHaveLength(0);
});

test("a preclaim compatibility failure without a competitor fails and cleans inputs", async () => {
  const fixture = await createQueuedPlanFixture();
  const notifications: string[] = [];
  fixture.controller.setTerminalRunObserver(async (run) => {
    notifications.push(run.status);
  });
  const result = await duringCompatibilityFailure(
    fixture,
    "ensure",
    async () => {},
  );

  expect(result?.status).toBe("failed");
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(result);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toBeUndefined();
  expect(fixture.runner.planJobs).toHaveLength(0);
  expect(fixture.store.inputDeletes).toEqual([fixture.planRun.id]);
  expect(notifications).toEqual(["failed"]);
});

test("a preclaim error cannot overwrite a started Plan requeued without a heartbeat", async () => {
  const fixture = await createQueuedPlanFixture();
  let winner: PlanRun | undefined;
  const result = await duringCompatibilityFailure(fixture, "ensure", async () => {
    const running = await claimQueuedSibling(fixture, "aba-lease");
    const requeued = await fixture.store.transitionRun({
      id: running.id, kind: "plan", expectFrom: ["running"],
      expectLeaseToken: "aba-lease", clearLeaseToken: true, clearHeartbeat: true,
      run: { ...running, status: "queued", heartbeatAt: undefined, updatedAt: 3 },
    });
    expect(requeued.won).toBe(true);
    winner = await fixture.store.getPlanRun(running.id);
  });
  expect(winner?.startedAt).toBe(2);
  expect(winner?.heartbeatAt).toBeUndefined();
  expect(result).toEqual(winner);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(fixture.planInputs);
  expect(fixture.store.inputDeletes).toHaveLength(0);
  expect(fixture.runner.planJobs).toHaveLength(0);
});

test("Plan dead-letter failure returns false when a sibling claim wins", async () => {
  const fixture = await createQueuedPlanFixture();
  let winner: PlanRun | undefined;
  const notifications: string[] = [];
  fixture.controller.setTerminalRunObserver(async (run) => {
    notifications.push(run.status);
  });
  fixture.store.afterPlanRead = async () => {
    winner = await claimQueuedSibling(fixture, "dlq-sibling");
  };
  const won = await fixture.controller.markRunFailed("plan", fixture.planRun.id, "delivery_exhausted");
  expect(won).toBe(false);
  expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(fixture.planInputs);
  expect(fixture.store.inputDeletes).toHaveLength(0);
  expect(notifications).toHaveLength(0);
  await renewPlanHeartbeat(fixture, winner!, "dlq-sibling");
});

test("Plan dead-letter failure reports its won transition and deletes inputs once", async () => {
  const fixture = await createQueuedPlanFixture();
  expect(await fixture.controller.markRunFailed("plan", fixture.planRun.id, "delivery_exhausted")).toBe(true);
  expect((await fixture.store.getPlanRun(fixture.planRun.id))?.status).toBe("failed");
  expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toBeUndefined();
  expect(fixture.store.inputDeletes).toEqual([fixture.planRun.id]);
  expect(await fixture.controller.markRunFailed("plan", fixture.planRun.id, "delivery_exhausted")).toBe(false);
  expect(fixture.store.inputDeletes).toEqual([fixture.planRun.id]);
});

for (const outcome of ["success", "failure"] as const) {
  test(`a leased Plan ${outcome} that loses its terminal CAS retains the successor's inputs`, async () => {
    const fixture = await createQueuedPlanFixture();
    let winner: PlanRun | undefined;
    const notifications: string[] = [];
    fixture.controller.setTerminalRunObserver(async (run) => {
      notifications.push(run.status);
    });
    fixture.runner.onPlan = async () => {
      const running = await fixture.store.getPlanRun(fixture.planRun.id);
      if (!running || running.status !== "running") throw new Error("Plan did not claim before dispatch");
      const takeover = await fixture.store.transitionRun({
        id: running.id, kind: "plan", expectFrom: ["running"],
        expectHeartbeatAt: running.heartbeatAt ?? null,
        setLeaseToken: "successor-lease", heartbeatAt: 2,
        run: { ...running, heartbeatAt: 2, updatedAt: 2 },
      });
      expect(takeover.won).toBe(true);
      winner = await fixture.store.getPlanRun(running.id);
      if (outcome === "failure") throw new Error("injected runner failure after lease loss");
    };
    const result = await fixture.controller.runQueuedPlan(fixture.planRun.id);
    expect(winner?.status).toBe("running");
    expect(result).toEqual(winner);
    expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(winner);
    expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(fixture.planInputs);
    expect(fixture.store.inputDeletes).toHaveLength(0);
    expect(notifications).toHaveLength(0);
    expect(fixture.runner.planJobs).toHaveLength(1);
    await renewPlanHeartbeat(fixture, winner!, "successor-lease");
  });
}

test("a won leased Plan failure deletes inputs before notifying, once", async () => {
  const fixture = await createQueuedPlanFixture();
  const notifications: string[] = [];
  fixture.controller.setTerminalRunObserver(async (run) => {
    notifications.push(`${run.status}:${(await fixture.store.getPlanRunInputs(run.id)) === undefined}`);
  });
  fixture.runner.onPlan = async () => { throw new Error("injected runner failure"); };
  const result = await fixture.controller.runQueuedPlan(fixture.planRun.id);
  expect(result?.status).toBe("failed");
  expect(result?.diagnostics?.some(
    (diagnostic) => diagnostic.code === "core_plan_elapsed_timings",
  )).toBeFalsy();
  expect(fixture.store.inputDeletes).toEqual([fixture.planRun.id]);
  expect(notifications).toEqual(["failed:true"]);
});

for (const phase of ["preclaim", "leased"] as const) {
  test(`${phase} input cleanup failure does not undo a won Plan failure or suppress notification`, async () => {
    const fixture = await createQueuedPlanFixture();
    fixture.store.failInputDeletion = true;
    const notifications: string[] = [];
    fixture.controller.setTerminalRunObserver(async (run) => { notifications.push(run.status); });
    fixture.runner.onPlan = async () => { throw new Error("injected runner failure"); };
    const result = phase === "preclaim"
      ? await duringCompatibilityFailure(fixture, "ensure", async () => {})
      : await fixture.controller.runQueuedPlan(fixture.planRun.id);
    expect(result?.status).toBe("failed");
    expect(await fixture.store.getPlanRun(fixture.planRun.id)).toEqual(result);
    expect(await fixture.store.getPlanRunInputs(fixture.planRun.id)).toEqual(fixture.planInputs);
    expect(fixture.store.inputDeletes).toEqual([fixture.planRun.id]);
    expect(notifications).toEqual(["failed"]);
  });
}

test("a restarted Plan cannot dispatch a different executor under the same profile ID", async () => {
  const { store, planRun } = await createQueuedPlanFixture();
  const replacement = recordingRunner();
  const previous = createDefaultRunnerProfiles(1)[0]!;
  const changed = { ...previous, executorId: "other.executor" };
  const controller = new OpenTofuController({
    store,
    runnerProfiles: [changed],
    runnerExecutors: new Map([[changed.executorId, replacement]]),
    now: () => 1,
    newId: newIdFactory(),
  });
  expect(planRun.runnerAssignment).toEqual({
    runnerProfileId: previous.id, executorId: previous.executorId, selfManaged: false,
  });
  await expect(controller.runQueuedPlan(planRun.id)).rejects.toMatchObject({
    details: { reason: "runner_assignment_changed" },
  });
  expect(replacement.planJobs).toHaveLength(0);
  expect((await store.getPlanRun(planRun.id))?.runnerAssignment).toEqual(planRun.runnerAssignment);
});

test("an executor cannot take over an old Plan by changing from official to customer-owned", async () => {
  const { store, planRun } = await createQueuedPlanFixture();
  const replacement = { ...recordingRunner(), customerOwnerAccountId: "another-owner" };
  const controller = new OpenTofuController({ store, runner: replacement, now: () => 1, newId: newIdFactory() });
  expect((await controller.listRunnerProfiles("not-the-owner")).runnerProfiles).toEqual([]);
  await expect(controller.runQueuedPlan(planRun.id)).rejects.toMatchObject({
    details: { reason: "runner_assignment_changed" },
  });
  expect(replacement.planJobs).toHaveLength(0);
});

async function connectedFixture(imagePolicy?: ConnectionRunnerHost["imagePolicy"], computeProvider?: "customer" | "operator") {
  const store = new CompatibilityReadPauseStore();
  const ownerAccountId = "user_test";
  const workspaceId = "workspace_test";
  const connectionId = "conn_existing";
  const executorId = "oci.host";
  const time = "2026-12-17T00:00:00Z";
  const target = { connectionId, ownerAccountId, workspaceId, executorId, computeProvider,
    imageDigest: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY.runnerArtifact.digest };
  const connection = {
    id: connectionId, ownerAccountId, workspaceId, scope: "workspace" as const,
    provider: "team/cloud", providerSource: "registry.example/team/cloud",
    displayName: "Existing cloud", status: "verified" as const, materialization: "secret" as const,
    envNames: ["CLOUD_TOKEN"], createdAt: time, updatedAt: time, verifiedAt: time,
    credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
      verifierId: "team.cloud", capabilities: ["runner.oci.launch"] },
  };
  await store.putConnection(connection);
  const isolated = recordingRunner();
  const events: string[] = [];
  const access = { allowed: true, spend: true, execute: true, revokeOnLaunch: false, wrongImage: false };
  const host: ConnectionRunnerHost = {
    imagePolicy,
    getConnection: (id) => store.getConnection(id),
    getOwnership: async (id) => store.getCapsuleOwnership(id),
    canRunInWorkspace: async (account, workspace) => access.allowed && account === ownerAccountId && workspace === workspaceId,
    authorize: async (input, control) => {
      expect(input.runId).toBe(control.runLease?.runId);
      expect(input.requestedBy).toBe(ownerAccountId);
      events.push("authorize");
      return { executionApproved: access.execute, spendingApproved: access.spend };
    },
    withIsolatedRunner: async (input, _control, dispatch) => {
      expect(input.connectionId).toBe(connection.id);
      expect(input).not.toHaveProperty("credentials");
      expect(input).not.toHaveProperty("variables");
      events.push("launch");
      if (access.revokeOnLaunch) access.allowed = false;
      try {
        return await dispatch(isolated, {
          runId: input.runId, profileId: input.profileId, isolation: "single-run",
          imageDigest: access.wrongImage ? PLAN_DIGEST : input.imageDigest,
        });
      } finally { events.push("cleanup"); }
    },
  };
  const { profileId, runner } = await createConnectionRunner(target, host);
  const base = createDefaultRunnerProfiles(1)[0]!;
  const profile = { ...base, id: profileId, executorId, executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY };
  const seeded = await seedCapsuleModel(store, {
    workspaceId, environment: "preview", requiredProviders: [], installConfig: { runnerId: profileId },
  });
  const owner = { capsuleId: seeded.capsule.id, ownerAccountId, ownershipEpoch: 1,
    managementState: "active" as const, managementEpoch: 1, storageRoot: "apps/" + seeded.capsule.id };
  expect(store.setCapsuleOwnership(owner)).toBe(true);
  const controller = new OpenTofuController({
    store, runnerProfiles: [base, profile], runnerExecutors: new Map([[executorId, runner]]),
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never, executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: () => 1, newId: newIdFactory(), enqueueRun: () => Promise.resolve(),
  });
  const create = () => controller.createCapsulePlan(seeded.capsule.id, { actor: ownerAccountId });
  return { controller, create, access, events, isolated, store, connection, owner, profile, runner, target, host };
}

test("an owned Runner reuses one verified connection without adding a deployment credential", async () => {
  const f = await connectedFixture();
  const { ownerAccountId, workspaceId } = f.target;
  expect((await f.controller.listRunnerProfiles(ownerAccountId, workspaceId)).runnerConnectionNames)
    .toEqual({ [f.profile.id]: "Existing cloud" });
  for (const [user, workspace] of [["other", workspaceId], [ownerAccountId, "other"], [ownerAccountId, undefined]]) {
    expect((await f.controller.listRunnerProfiles(user, workspace)).runnerProfiles.some((p) => p.id === f.profile.id)).toBe(false);
  }
  const { planRun } = await f.create();
  expect(f.events).toEqual([]);
  const saved = await f.store.getPlanRun(planRun.id);
  expect(saved?.runnerAssignment).toMatchObject({ selfManaged: true, connectionBacked: true, runnerProfileId: f.profile.id });
  expect(JSON.stringify(saved?.runnerAssignment)).not.toContain(f.connection.id);
  const result = await f.controller.runQueuedPlan(planRun.id);
  expect(result?.status).not.toBe("failed");
  expect(f.events).toEqual(["authorize", "launch", "cleanup"]);
  expect(f.isolated.planJobs).toHaveLength(1);
  expect(f.isolated.planJobs[0]?.credentials?.env ?? {}).toEqual({});
});

test("a deployment-only connection, revoked access or changed revision cannot start an OCI Runner", async () => {
  const f = await connectedFixture();
  const { planRun } = await f.create();
  await f.store.putConnection({ ...f.connection, credentialVerification: undefined });
  await expect(createConnectionRunner(f.target, f.host)).rejects.toThrow("unavailable");
  await expect(f.controller.runQueuedPlan(planRun.id)).rejects.toThrow("unavailable");
  await f.store.putConnection({ ...f.connection, updatedAt: "2026-12-18T00:00:00Z" });
  expect((await createConnectionRunner(f.target, f.host)).profileId).not.toBe(f.profile.id);
  await expect(f.controller.runQueuedPlan(planRun.id)).rejects.toThrow("unavailable");
  expect(f.events).toEqual([]);
});

for (const flag of ["spend", "execute", "revokeOnLaunch", "wrongImage"] as const) {
  test("connection-backed Plan stops before job delivery on " + flag, async () => {
    const f = await connectedFixture();
    const { planRun } = await f.create();
    const launched = flag === "revokeOnLaunch" || flag === "wrongImage";
    f.access[flag] = launched;
    const result = await f.controller.runQueuedPlan(planRun.id);
    expect(result?.status).toBe("failed");
    expect(f.isolated.planJobs).toHaveLength(0);
    expect(f.events).toEqual(launched ? ["authorize", "launch", "cleanup"] : ["authorize"]);
  });
}

test("a Runner connection must be chosen explicitly and match the approved OCI image", async () => {
  const f = await connectedFixture();
  await expect(f.runner.connectionTarget!({
    ...f.profile, executionEvidenceAuthority: {
      ...FIXTURE_EXECUTION_EVIDENCE_AUTHORITY, runnerArtifact: { digest: PLAN_DIGEST, immutable: true },
    },
  }, f.target.workspaceId)).rejects.toThrow("unavailable");
  expect(() => new OpenTofuController({
    store: f.store, runnerProfiles: [f.profile], defaultRunnerProfileId: f.profile.id,
    runnerExecutors: new Map([[f.target.executorId, f.runner]]),
  })).toThrow("selected explicitly");
  expect(f.events).toEqual([]);
});

test("an interrupted Plan cannot use a plain customer executor under a connection-backed profile", async () => {
  const f = await connectedFixture();
  const { planRun } = await f.create();
  const other = { ...recordingRunner(), customerOwnerAccountId: f.target.ownerAccountId };
  const restarted = new OpenTofuController({
    store: f.store, runnerProfiles: [createDefaultRunnerProfiles(1)[0]!, f.profile],
    runnerExecutors: new Map([[f.target.executorId, other]]),
  });
  await expect(restarted.runQueuedPlan(planRun.id)).rejects.toMatchObject({
    details: { reason: "runner_assignment_changed" },
  });
  expect(other.planJobs).toHaveLength(0);
});

test("a selected install destination never verifies an unrelated cloud", async () => {
  let checks = 0;
  const f = await connectedFixture({
    standardExecutorId: "standard.host", standardImageDigest: PLAN_DIGEST, label: "Custom",
    verify: async (target) => {
      checks++;
      return { imageDigest: target.imageDigest, compatible: true, trusted: true };
    },
  });
  const { ownerAccountId, workspaceId } = f.target;
  checks = 0;
  const other = await f.controller.listRunnerProfiles(ownerAccountId, workspaceId, "unrelated");
  expect(other.runnerProfiles).toEqual([]);
  expect(checks).toBe(0);
  const mine = await f.controller.listRunnerProfiles(ownerAccountId, workspaceId, f.profile.id);
  expect(mine.runnerProfiles.map(item => item.id)).toEqual([f.profile.id]);
  expect(checks).toBe(1);
  f.access.allowed = false;
  expect((await f.controller.listRunnerProfiles(ownerAccountId, workspaceId, f.profile.id)).runnerProfiles).toEqual([]);
  expect(f.events).toEqual([]);
});

test("billing admission for a connection Runner uses the live target and cannot switch to official funding", async () => {
  const f = await connectedFixture();
  const { planRun } = await f.create();
  const request = { workspaceId: f.target.workspaceId, planRunId: planRun.id, phase: "admit" } as const;
  expect(await f.controller.readRunnerExecution(request)).toEqual({
    workspaceId: f.target.workspaceId, planRunId: planRun.id, capsuleId: f.owner.capsuleId,
    billingSubjectId: f.owner.ownerAccountId, runnerProfileId: f.profile.id, funding: "self", authorized: true,
  });
  f.access.allowed = false;
  await expect(f.controller.readRunnerExecution(request)).rejects.toMatchObject({
    details: { reason: "runner_connection_unavailable" },
  });
  expect((await f.controller.listRunnerProfiles(f.target.ownerAccountId, f.target.workspaceId))
    .runnerProfiles.some((profile) => profile.id === f.profile.id)).toBe(false);
  expect(f.events).toEqual([]);
});


test("withdrawing a reviewed custom image after queuing never launches the standard or custom Runner", async () => {
  let trusted = true;
  const f = await connectedFixture({
    standardExecutorId: "standard.host", standardImageDigest: PLAN_DIGEST, label: "Custom",
    verify: async (target) => ({ imageDigest: target.imageDigest, compatible: true, trusted }),
  });
  const { planRun } = await f.create();
  expect(planRun.runnerProfileId).toBe(f.profile.id);
  trusted = false;
  await expect(f.controller.runQueuedPlan(planRun.id)).rejects.toThrow("unavailable");
  expect(f.isolated.planJobs).toHaveLength(0);
  expect(f.events).toEqual([]);
});

test("an account-owned connection can use operator compute without inheriting a customer exemption", async () => {
  const f = await connectedFixture(undefined, "operator");
  const customer = await connectedFixture(undefined, "customer");
  const legacy = await connectedFixture();
  expect(customer.profile.id).toBe(legacy.profile.id);
  expect(f.profile.id).not.toBe(customer.profile.id);
  expect(f.target.imageDigest).toBe(customer.target.imageDigest);
  const { ownerAccountId, workspaceId } = f.target;
  const catalog = await f.controller.listRunnerProfiles(ownerAccountId, workspaceId);
  expect(catalog.operatorRunnerProfileIds).toEqual([f.profile.id]);
  expect((await f.controller.listRunnerProfiles("other", workspaceId)).operatorRunnerProfileIds).toBeUndefined();
  const { planRun } = await f.create();
  const proof = { workspaceId, planRunId: planRun.id, phase: "admit" as const };
  expect(await f.controller.readRunnerExecution(proof)).toMatchObject({
    authorized: true, billingSubjectId: ownerAccountId, funding: "official", runnerProfileId: f.profile.id, awaitingDispatch: true,
  });
  expect(planRun).not.toHaveProperty("runnerAssignment");
  expect((await f.store.getPlanRun(planRun.id))?.runnerAssignment).toMatchObject({ selfManaged: false, connectionBacked: true });
  const changed = new OpenTofuController({
    store: f.store, runnerProfiles: [createDefaultRunnerProfiles(1)[0]!, f.profile],
    runnerExecutors: new Map([[f.target.executorId, customer.runner]]),
  });
  await expect(changed.readRunnerExecution(proof)).rejects.toMatchObject({ details: { reason: "runner_assignment_changed" } });
  await expect(changed.runQueuedPlan(planRun.id)).rejects.toMatchObject({ details: { reason: "runner_assignment_changed" } });
  expect(customer.events).toEqual([]);
  expect((await f.controller.runQueuedPlan(planRun.id)).status).not.toBe("failed");
  expect(f.events).toEqual(["authorize", "launch", "cleanup"]);
  expect(f.isolated.planJobs).toHaveLength(1);
});
