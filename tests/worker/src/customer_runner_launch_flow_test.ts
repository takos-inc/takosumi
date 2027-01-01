import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDefaultRunnerProfiles } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { createCustomerRunnerHost, type CustomerRunnerHostContext,
  type CustomerRunnerHostEnv } from "../../../deploy/cloudflare/customer-runner-host.ts";
import { connectionContainerRunner } from "../../../worker/src/connection_container_runner.ts";
import { remoteConnectionLauncher, remoteContainerDriver } from "../../../worker/src/remote_connection_runner.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import type { ContainerHostContext } from "../../../worker/src/connection_run_relay.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority } from "../../helpers/deploy-control/model_fixture.ts";

const accountId = "a".repeat(32);
const profileId = `oci-${"b".repeat(64)}`;
const imageDigest = authority.executorArtifact.digest;
const imageName = "runner";
const image = `registry.cloudflare.com/${accountId}/runner@${imageDigest}`;
const archiveRef = "apps/cap_1/sources/source_1/snapshots/snap_1/source.tar.zst";
const archiveBytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]);
const archiveDigest = `sha256:${createHash("sha256").update(archiveBytes).digest("hex")}`;
const commit = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";

class MemoryStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string) { return this.values.get(key) as T | undefined; }
  async put<T>(key: string, value: T) { this.values.set(key, value); }
  async delete(key: string) { return this.values.delete(key); }
  async list<T>(options?: { prefix?: string }) {
    return new Map([...this.values].filter(([key]) => key.startsWith(options?.prefix ?? ""))) as Map<string, T>;
  }
  async transaction<T>(operation: (storage: MemoryStorage) => Promise<T>) { return operation(this); }
  async sync() {}
  async getAlarm() { return null; }
  async setAlarm(_at: number | Date) {}
}

class MemoryBucket {
  readonly objects = new Map<string, Uint8Array>();
  readonly metadata = new Map<string, Record<string, string>>();
  async put(key: string, input: ArrayBuffer | ArrayBufferView | ReadableStream | string | null,
    options?: { customMetadata?: Record<string, string> }) {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input)
      : input === null ? new Uint8Array() : input instanceof ArrayBuffer ? new Uint8Array(input)
      : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(await new Response(input).arrayBuffer());
    this.objects.set(key, bytes.slice());
    this.metadata.set(key, options?.customMetadata ?? {});
    return this.object(key)!;
  }
  object(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { key, size: bytes.byteLength, etag: "test", customMetadata: this.metadata.get(key) ?? {},
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes.slice()); controller.close(); } }),
      arrayBuffer: async () => bytes.slice().buffer } : null;
  }
  async get(key: string) { return this.object(key); }
  async head(key: string) { return this.object(key); }
  async delete(key: string) { this.objects.delete(key); }
}

type Task = {
  readonly invocation: Record<string, unknown>;
  readonly approvalId: string;
  readonly digest: string;
  readonly host: { fetch(request: Request): Promise<Response> };
  readonly started: () => number;
  readonly retired: () => number;
};

class Base { constructor(_ctx: CustomerRunnerHostContext, _env: CustomerRunnerHostEnv) {} }
const Host = createCustomerRunnerHost(Base);

/** The real private Host for one approved invocation, in front of a fake guest. */
async function hostedTask(tasks: Map<string, Task>, guest: (request: Request) => Promise<Response>,
  invocation: Record<string, unknown>, approvalId: string): Promise<Task> {
  const digest = await stableJsonDigest(invocation);
  let starts = 0;
  let retires = 0;
  const container = {
    images: { [imageName]: image }, running: false,
    start() { starts++; this.running = true; },
    getTcpPort(port: number) { expect(port).toBe(8080); return { fetch: guest }; },
    async destroy() { retires++; this.running = false; },
  };
  const owner = { async fetch(request: Request) {
    const input = await request.json() as { nonce: string; invocationDigest?: string };
    const profile = { nonce: input.nonce, enrollmentCurrent: true, profileId,
      imageDigest, imageName, instance: "lite", launchAuthority: "private-container-host-v1",
      accountId };
    return Response.json(new URL(request.url).pathname.endsWith("/profile") ? profile : {
      ...profile, leaseCurrent: true, invocationDigest: input.invocationDigest, invocation,
      executionApproved: true, spendingApproved: true, approvalId, expiresAt: Date.now() + 120_000,
    });
  } };
  const host = new Host({ container, storage: new MemoryStorage() } as CustomerRunnerHostContext, {
    CUSTOMER_RUNNER_OWNER: owner, CUSTOMER_RUNNER_IMAGE_NAME: imageName,
    CUSTOMER_RUNNER_IMAGE_DIGEST: imageDigest, CUSTOMER_RUNNER_INSTANCE: "lite",
    CUSTOMER_RUNNER_ENABLE_INTERNET: "true", CUSTOMER_RUNNER_ACCOUNT_ID: accountId,
    CUSTOMER_RUNNER_LAUNCH_AUTHORITY: "private-container-host-v1",
  });
  const task = { invocation, approvalId, digest, host, started: () => starts, retired: () => retires };
  tasks.set(digest, task);
  return task;
}

test("private Cloudflare task relays SourceSync archive and restores it for compatibility", async () => {
  const sourceBucket = new MemoryBucket();
  const runOwnerStorage = new MemoryStorage();
  const tasks = new Map<string, Task>();
  const guestCalls: string[] = [];
  const hostReplies: string[] = [];
  let restoredArchive: Uint8Array | undefined;
  const guest = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    guestCalls.push(`${request.method} ${path}`);
    if (path === "/healthz") return Response.json({ ok: true });
    if (path === "/runs/sync_1" && request.method === "POST") {
      const envelope = await request.json() as { action: string; request: { source: { ref: string } } };
      expect(envelope.action).toBe("source_sync");
      expect(envelope.request.source.ref).toBe("main");
      return Response.json({ runId: "sync_1", action: "source_sync", status: "succeeded", exitCode: 0,
        resolvedCommit: commit, repositoryModules: { status: "ready", scopePath: ".", modules: [] },
        sourceArchive: { kind: "runner-local", ref: archiveRef, digest: archiveDigest,
          contentType: "application/zstd", sizeBytes: archiveBytes.byteLength } });
    }
    if (path === "/runs/sync_1/artifacts/source-archive" && request.method === "GET")
      return new Response(archiveBytes.slice(), { headers: { "content-type": "application/zstd" } });
    if (path === "/runs/compat_1/source-archive/restore" && request.method === "PUT") {
      restoredArchive = new Uint8Array(await request.arrayBuffer());
      return Response.json({ ok: true });
    }
    if (path === "/runs/compat_1" && request.method === "POST") {
      const envelope = await request.json() as { action: string };
      expect(envelope.action).toBe("compatibility_check");
      return Response.json({ runId: "compat_1", action: "compatibility_check", status: "succeeded",
        exitCode: 0, files: [{ path: "main.tf", text: "terraform {}\n" }] });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  };
  const newTask = (invocation: Record<string, unknown>, approvalId: string) =>
    hostedTask(tasks, guest, invocation, approvalId);
  const sourceInvocation = { connectionId: "conn_1", ownerAccountId: "owner", workspaceId: "spc_1",
    executorId: "executor_1", imageDigest, capsuleId: "cap_1", planRunId: "sync_1",
    requestedBy: "owner", runId: "sync_1", phase: "source_sync", profileId,
    connectionRevision: "revision_1", sourceId: "source_1",
    sourceUrl: "https://example.test/repo.git", sourceRef: "main", sourcePath: ".",
    sourceArchiveRef: archiveRef };
  const sourceTask = await newTask(sourceInvocation, "approval_sync");
  const client = { async fetch(request: Request) {
    const url = new URL(request.url);
    const match = /^\/v1\/tasks\/([a-f0-9]{64})\//u.exec(url.pathname);
    const task = match && (url.pathname.endsWith("/verify") ? sourceTask : tasks.get(`sha256:${match[1]}`));
    if (!task) return new Response(null, { status: 404 });
    const response = await task.host.fetch(request);
    hostReplies.push(`${request.method} ${url.pathname.split("/").at(-1)} ${response.status}`);
    return response;
  } };
  const env = { R2_SOURCE: sourceBucket, R2_STATE: new MemoryBucket(), R2_ARTIFACTS: new MemoryBucket(),
    TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_EXECUTION_HOST: { fetch: async () => { throw new Error("unexpected Takoserver dispatch"); } },
  } as unknown as CloudflareWorkerEnv;
  const runnerProfile = { ...createDefaultRunnerProfiles(1)[0]!, id: profileId,
    executorId: "executor_1", executionEvidenceAuthority: authority };
  const approval = (id: string) => ({ executionApproved: true as const, spendingApproved: true as const,
    approvalId: id, expiresAt: Date.now() + 120_000 });
  const control = (id: string) => ({ runLease: { runId: id, leaseToken: `lease_${id}` },
    approvalExpiresAt: Date.now() + 120_000, checkClaim: async () => {} });
  const launch = remoteConnectionLauncher(env, {
    origin: "https://customer-runner.internal", client, profileId, imageDigest,
    launchAuthority: "private-container-host-v1", accountId, imageName,
    contextForRun: async () => ({ storage: runOwnerStorage } as ContainerHostContext),
  });
  const syncResult = await launch(sourceInvocation, control("sync_1"),
    async (runner) => runner.sourceSync!({ runId: "sync_1", workspaceId: "spc_1", sourceId: "source_1",
      ownerCapsuleId: "cap_1", actorAccountId: "owner", runnerProfileId: profileId,
      runnerProfile, source: { url: sourceInvocation.sourceUrl, ref: "main", path: "." }, archiveRef }),
    approval("approval_sync"));
  expect(syncResult.archiveDigest).toBe(archiveDigest);
  expect(sourceBucket.objects.get(archiveRef)).toEqual(archiveBytes);
  expect(sourceTask.started()).toBe(1);
  expect(sourceTask.retired()).toBe(1);
  const compatInvocation = { ...sourceInvocation, runId: "compat_1", planRunId: "compat_1",
    phase: "compatibility_check", sourceSnapshotId: "snap_1", sourceArchiveDigest: archiveDigest,
    modulePath: ".", requireProviderMirror: false, installPlanId: "install_1" };
  const compatTask = await newTask(compatInvocation, "approval_compat");
  const compatResult = await launch(compatInvocation, control("compat_1"),
    async (runner) => runner.readCapsuleSourceFiles!({ runId: "compat_1", workspaceId: "spc_1",
      sourceId: "source_1", ownerCapsuleId: "cap_1", actorAccountId: "owner",
      runnerProfileId: profileId, runnerProfile, sourceArchiveRef: archiveRef,
      sourceSnapshot: { id: "snap_1", origin: "git", workspaceId: "spc_1", sourceId: "source_1",
        url: sourceInvocation.sourceUrl, ref: "main", resolvedCommit: commit, path: ".",
        archiveRef, archiveDigest, archiveSizeBytes: archiveBytes.byteLength,
        fetchedByRunId: "sync_1", fetchedAt: "2026-12-29T00:00:00Z" }, modulePath: ".",
      requireProviderMirror: false, installPlanId: "install_1" }), approval("approval_compat"));
  expect(compatResult).toEqual([{ path: "main.tf", text: "terraform {}\n" }]);
  expect(restoredArchive).toEqual(archiveBytes);
  expect(compatTask.started()).toBe(1);
  expect(compatTask.retired()).toBe(1);
  for (const reply of ["POST open 201", "GET healthz 200", "POST retire 204",
    "POST sync_1 200", "GET source-archive 200", "PUT restore 200", "POST compat_1 200"]) {
    expect(hostReplies).toContain(reply);
  }
  expect(guestCalls).toContain("POST /runs/sync_1");
  expect(guestCalls).toContain("GET /runs/sync_1/artifacts/source-archive");
  expect(guestCalls).toContain("PUT /runs/compat_1/source-archive/restore");
  expect(guestCalls).toContain("POST /runs/compat_1");
});

test("only a failure before the one job is sent proves an app change never started", async () => {
  const invocation = { connectionId: "conn_1", ownerAccountId: "owner", workspaceId: "spc_1",
    executorId: "executor_1", imageDigest, capsuleId: "cap_1", planRunId: "plan_1",
    requestedBy: "owner", runId: "apply_1", phase: "destroy" as const, profileId,
    connectionRevision: "revision_1" };
  const run = async (input: { phase?: "destroy" | "plan"; open?: number; send?: boolean; aborted?: boolean }) => {
    const task = { ...invocation, phase: input.phase ?? "destroy" };
    const digest = await stableJsonDigest(task);
    const abort = new AbortController();
    const driver = remoteContainerDriver({ origin: "https://customer-runner.internal", profileId,
      contextForRun: async () => ({}) as ContainerHostContext,
      client: { async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/open")) {
          if (input.aborted) abort.abort(new Error("cancelled"));
          return new Response(JSON.stringify({ runId: task.runId, profileId, imageDigest, isolation: "single-run",
            invocationDigest: digest }), { status: input.open ?? 201, headers: { "content-type": "application/json" } });
        }
        if (path.endsWith("/retire")) return new Response(null, { status: 204 });
        throw new Error("lost reply");
      } } });
    const expiresAt = Date.now() + 60_000;
    return driver.withTask(task, { runLease: { runId: task.runId, leaseToken: "lease" }, signal: abort.signal,
      approvalExpiresAt: expiresAt, checkClaim: async () => {} },
    { executionApproved: true, spendingApproved: true, approvalId: "approval", expiresAt }, async (_receipt, transport) => {
      if (input.send) await transport.fetch(new Request("https://guest/runs/plan_1", { method: "POST", body: "{}" }));
      throw new Error("stopped");
    }).then(() => undefined, (error: unknown) => (error as { reason?: string }).reason ?? "undecided");
  };
  expect(await run({ open: 403 })).toBe("runner_mutation_not_dispatched");
  expect(await run({})).toBe("runner_mutation_not_dispatched");
  expect(await run({ send: true })).toBe("undecided");
  expect(await run({ open: 403, phase: "plan" })).toBe("undecided");
  expect(await run({ open: 403, aborted: true })).toBe("undecided");
});

test("a job is told to stop before the Runner host cuts off its reply", async () => {
  const task = { connectionId: "conn_1", ownerAccountId: "owner", workspaceId: "spc_1",
    executorId: "executor_1", imageDigest, capsuleId: "cap_1", planRunId: "plan_1",
    requestedBy: "owner", runId: "apply_1", phase: "destroy" as const, profileId,
    connectionRevision: "revision_1" };
  const digest = await stableJsonDigest(task);
  const send = async (asked?: string) => {
    let budget: string | null = null;
    const driver = remoteContainerDriver({ origin: "https://customer-runner.internal", profileId,
      contextForRun: async () => ({}) as ContainerHostContext,
      client: { async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/open")) return new Response(JSON.stringify({ runId: task.runId, profileId,
          imageDigest, isolation: "single-run", invocationDigest: digest }),
        { status: 201, headers: { "content-type": "application/json" } });
        if (path.endsWith("/retire")) return new Response(null, { status: 204 });
        budget = request.headers.get("x-takosumi-runner-budget-ms");
        return Response.json({});
      } } });
    const expiresAt = Date.now() + 600_000;
    await driver.withTask(task, { runLease: { runId: task.runId, leaseToken: "lease" },
      approvalExpiresAt: expiresAt, checkClaim: async () => {} },
    { executionApproved: true, spendingApproved: true, approvalId: "approval", expiresAt },
    async (_receipt, transport) => {
      await transport.fetch(new Request("https://guest/runs/plan_1", { method: "POST", body: "{}",
        ...(asked ? { headers: { "x-takosumi-runner-budget-ms": asked } } : {}) }));
    });
    return Number(budget);
  };
  for (const asked of [undefined, "780000"]) {
    const budget = await send(asked);
    expect(budget).toBeGreaterThan(500_000);
    expect(budget).toBeLessThanOrEqual(570_000);
  }
  expect(await send("120000")).toBe(120_000);
});

test("an app's install, update, rollback and uninstall Runs all pass the private customer Host", async () => {
  const stored = new MemoryBucket();
  const state = new MemoryBucket();
  const tasks = new Map<string, Task>();
  const planBytes = new TextEncoder().encode("saved plan");
  const planDigest = `sha256:${createHash("sha256").update(planBytes).digest("hex")}`;
  const serial = (value: number) => new TextEncoder().encode(JSON.stringify({ version: 4, lineage: "app", serial: value }));
  const submitted: string[] = [];
  let guestState = serial(0);
  let restored: string | undefined;
  let plannedOn = { lineage: "", serial: 0 };
  const guest = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return Response.json({ ok: true });
    if (path.endsWith("/artifacts/tfplan")) return request.method === "GET" ? new Response(planBytes) : Response.json({ ok: true });
    if (path.endsWith("/artifacts/tfstate")) {
      if (request.method === "GET") return new Response(guestState.slice());
      restored = await request.text();
      return Response.json({ ok: true });
    }
    if (path.endsWith("/plan-state-metadata")) return Response.json(plannedOn);
    if (path.endsWith("/source-archive/restore")) return Response.json({ ok: true });
    if (request.method !== "POST") return Response.json({ error: "absent" }, { status: 404 });
    const { action } = await request.json() as { action: string };
    submitted.push(action);
    return Response.json(action === "plan" ? { status: "succeeded", planDigest,
      planArtifact: { kind: "runner-local", ref: "runner-local://tfplan", digest: planDigest } }
      : { status: "succeeded", exitCode: 0, outputs: {} });
  };
  const client = { async fetch(request: Request) {
    const match = /^\/v1\/tasks\/([a-f0-9]{64})\//u.exec(new URL(request.url).pathname);
    const task = new URL(request.url).pathname.endsWith("/verify")
      ? [...tasks.values()][0] : tasks.get(`sha256:${match?.[1]}`);
    return task ? task.host.fetch(request) : new Response(null, { status: 404 });
  } };
  const sourceBucket = new MemoryBucket();
  // The reused archive of an app installed before it owned its Source.
  const installedArchive = "workspaces/spc_1/sources/source_1/snapshots/snap_1/source.tar.zst";
  await sourceBucket.put(installedArchive, archiveBytes);
  const env = { R2_SOURCE: sourceBucket, R2_STATE: state, R2_ARTIFACTS: stored,
    TAKOSUMI_SECRET_STORE_PASSPHRASE: "test-passphrase-for-runner-state",
    TAKOSUMI_TAKOFORM_RUNNER_MODE: "required" } as unknown as CloudflareWorkerEnv;
  const runnerProfile = { ...createDefaultRunnerProfiles(1)[0]!, id: profileId, executorId: "executor_1",
    executionEvidenceAuthority: authority };
  const contexts = new Map<string, MemoryStorage>();
  const launch = remoteConnectionLauncher(env, { origin: "https://customer-runner.internal", client, profileId,
    imageDigest, launchAuthority: "private-container-host-v1", accountId, imageName,
    contextForRun: async id => {
      if (!contexts.has(id)) contexts.set(id, new MemoryStorage());
      return { storage: contexts.get(id) } as unknown as ContainerHostContext;
    } });
  const base = { connectionId: "conn_1", ownerAccountId: "owner", workspaceId: "spc_1", executorId: "executor_1",
    imageDigest, capsuleId: "cap_1", requestedBy: "owner", profileId, connectionRevision: "revision_1" };
  const root = "apps/cap_1";
  const stateRef = (generation: number) =>
    `${root}/environments/production/state-versions/${String(generation).padStart(8, "0")}.tfstate.enc`;
  const scope = (generation: number, prior: number) => ({ subject: { kind: "capsule" as const, id: "cap_1" },
    workspaceId: "spc_1", capsuleId: "cap_1", environment: "production", generation, stateRef: stateRef(generation),
    ...(prior ? { priorState: { generation: prior, stateRef: stateRef(prior), createdByRunId: `apply_${prior}`,
      digest: `sha256:${createHash("sha256").update(serial(prior)).digest("hex")}` } } : {}) });
  const start = async (invocation: Record<string, unknown> & { runId: string },
    use: Parameters<typeof launch>[2]) => {
    const approvalId = `approval_${invocation.runId}`;
    await hostedTask(tasks, guest, invocation, approvalId);
    return launch(invocation as never, { runLease: { runId: invocation.runId, leaseToken: "lease" },
      approvalExpiresAt: Date.now() + 120_000, checkClaim: async () => {} }, use,
    { executionApproved: true, spendingApproved: true, approvalId, expiresAt: Date.now() + 120_000 });
  };
  for (const [index, [operation, origin]] of ([["create"], ["update"], ["update", "rollback"], ["destroy"]] as
    [string, string?][]).entries()) {
    const generation = index + 1;
    const planRunId = `plan_${generation}`;
    const planRun = { id: planRunId, workspaceId: "spc_1", capsuleId: "cap_1", runnerProfileId: profileId, operation,
      ownershipEpoch: 0, appManagementEpoch: 0, requiredProviders: [],
      runnerAssignment: { selfManaged: true, connectionBacked: true },
      ...(origin ? { origin: { kind: origin, stateVersionId: "state_1" } } : {}) };
    const sourceArchive = { ref: installedArchive, digest: archiveDigest };
    restored = undefined;
    const planned = await start({ ...base, runId: planRunId, planRunId, phase: "plan" },
      async runner => runner.plan({ planRun, runnerProfile, variables: {}, sourceArchive,
        stateScope: scope(index, index) } as never)) as { planArtifact: unknown };
    expect(restored).toBe(index ? new TextDecoder().decode(serial(index)) : undefined);
    plannedOn = { lineage: index ? "app" : "", serial: index };
    guestState = serial(generation);
    const phase = operation === "destroy" ? "destroy" as const : "apply" as const;
    const applyRunId = `apply_${generation}`;
    const job = { planRun: { ...planRun, planDigest }, runnerProfile, sourceArchive,
      applyRun: { id: applyRunId, planRunId, workspaceId: "spc_1", capsuleId: "cap_1", runnerProfileId: profileId,
        operation, ownershipEpoch: 0, appManagementEpoch: 0 },
      planArtifact: planned.planArtifact, stateScope: scope(generation, index), executionEvidenceAuthority: authority,
      executionEvidenceCommit: { stateVersionId: `state_${generation}`,
        ...(phase === "destroy" ? { destroyed: true } : { outputId: `out_${generation}` }) },
      ...(phase === "destroy" ? {} : { rawOutputRef: `${root}/runs/${applyRunId}/outputs.raw.json.enc` }) };
    await start({ ...base, runId: applyRunId, planRunId, phase },
      async runner => phase === "destroy" ? runner.destroy!(job as never) : runner.apply(job as never));
    expect(state.objects.has(stateRef(generation))).toBe(true);
  }
  expect(submitted).toEqual(["plan", "apply", "plan", "apply", "plan", "apply", "plan", "destroy"]);
});
