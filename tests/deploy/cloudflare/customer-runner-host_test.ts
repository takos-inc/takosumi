import { expect, test } from "bun:test";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import { createCustomerRunnerHost, type CustomerRunnerContainer,
  type CustomerRunnerHostContext, type CustomerRunnerHostEnv } from "../../../deploy/cloudflare/customer-runner-host.ts";
import { enrolledRemoteConnection, remoteRunnerRelayHeaders } from "../../../worker/src/remote_connection_runner.ts";
import { remoteRunnerApproval } from "../../../worker/src/remote_runner_approval.ts";

const profileId = `oci-${"a".repeat(64)}`;
const imageDigest = `sha256:${"b".repeat(64)}`;
const invocation = {
  connectionId: "connection_1", ownerAccountId: "account_1", workspaceId: "workspace_1",
  executorId: "executor_1", imageDigest, capsuleId: "capsule_1", planRunId: "run_1",
  requestedBy: "account_1", runId: "run_1", phase: "plan" as const, profileId,
  connectionRevision: "revision_1",
};
const approvalId = "approval_1";

function setup(options: { revoked?: boolean; wrongImage?: boolean; wrongNonce?: boolean;
  privateAuthority?: boolean; ownerDowngrade?: boolean; taskDowngrade?: boolean; wrongAccount?: boolean;
  expired?: boolean; taskInvocation?: ConnectionRunnerInvocation } = {}) {
  const rows = new Map<string, unknown>();
  let alarmAt = 0;
  let starts = 0;
  let destroys = 0;
  let portCalls = 0;
  const portRequests: { path: string; method: string; lockDigest: string | null }[] = [];
  let revoked = options.revoked ?? false;
  const account = "a".repeat(32);
  const image = `registry.cloudflare.com/${options.privateAuthority
    ? options.wrongAccount ? "b".repeat(32) : account : "account"}/runner@${imageDigest}`;
  const container: CustomerRunnerContainer = {
    images: { base: options.wrongImage ? `registry.cloudflare.com/account/runner@sha256:${"c".repeat(64)}` : image },
    running: false,
    start(_config) { starts += 1; (this as { running: boolean }).running = true; },
    getTcpPort(port) {
      expect(port).toBe(8080);
      return { async fetch(request: Request) {
        portCalls += 1;
        portRequests.push({ path: new URL(request.url).pathname, method: request.method,
          lockDigest: request.headers.get("x-takosumi-provider-lock-restore-digest") });
        return new Response(new URL(request.url).pathname === "/healthz" ? "ok" : "stored", { status: 200 });
      } };
    },
    async destroy() { destroys += 1; (this as { running: boolean }).running = false; },
  };
  const storage: CustomerRunnerHostContext["storage"] = {
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async put<T>(key: string, value: T) { rows.set(key, value); },
    async transaction<T>(operation: (txn: { get<T>(key: string): Promise<T | undefined>; put<T>(key: string, value: T): Promise<void> }) => Promise<T>) { return operation(this); },
    async setAlarm(when: number) { alarmAt = when; },
  };
  const owner = { async fetch(request: Request) {
    const input = await request.json() as { nonce: string; profileId?: string; invocationDigest?: string };
    if (revoked) return new Response(null, { status: 403 });
    if (new URL(request.url).pathname.endsWith("/profile")) return Response.json({
      nonce: options.wrongNonce ? "other" : input.nonce, enrollmentCurrent: true,
      profileId, imageDigest, imageName: "base", instance: "lite",
      ...(options.privateAuthority && !options.ownerDowngrade
        ? { launchAuthority: "private-container-host-v1", accountId: account } : {}),
    });
    return Response.json({
      nonce: options.wrongNonce ? "other" : input.nonce, enrollmentCurrent: true, leaseCurrent: true,
      invocationDigest: input.invocationDigest, invocation: options.taskInvocation ?? invocation,
      profileId, imageDigest,
      imageName: "base", instance: "lite", executionApproved: true, spendingApproved: true,
      ...(options.privateAuthority && !options.ownerDowngrade && !options.taskDowngrade
        ? { launchAuthority: "private-container-host-v1", accountId: account } : {}),
      approvalId, expiresAt: options.expired ? Date.now() - 1 : Date.now() + 600_000,
    });
  } };
  const env: CustomerRunnerHostEnv = {
    CUSTOMER_RUNNER_OWNER: owner,
    CUSTOMER_RUNNER_IMAGE_NAME: "base", CUSTOMER_RUNNER_IMAGE_DIGEST: imageDigest,
    CUSTOMER_RUNNER_INSTANCE: "lite", CUSTOMER_RUNNER_ENABLE_INTERNET: "false",
    ...(options.privateAuthority ? { CUSTOMER_RUNNER_LAUNCH_AUTHORITY: "private-container-host-v1" as const,
      CUSTOMER_RUNNER_ACCOUNT_ID: account } : {}),
  };
  class Base { constructor(_ctx: CustomerRunnerHostContext, _env: CustomerRunnerHostEnv) {} }
  const Host = createCustomerRunnerHost(Base);
  const context: CustomerRunnerHostContext = { container, storage };
  const host = new Host(context, env);
  return { host, Host, context, env, rows, container, setRevoked: (value: boolean) => { revoked = value; },
    counters: () => ({ starts, destroys, portCalls, alarmAt }), portRequests };
}

test("private owner enrollment, per-run approval and exact named Container govern one task", async () => {
  const digest = await stableJsonDigest(invocation);
  const ticket = { profileId, imageDigest, runId: invocation.runId,
    planRunId: invocation.planRunId, phase: invocation.phase,
    expiresAt: Date.now() + 300_000, approvalDigest: await stableJsonDigest(approvalId) };
  const root = `https://customer-runner.internal/v1/tasks/${digest.slice(7)}`;
  const { host, setRevoked, counters } = setup();
  const req = (path: string, body: unknown) => new Request(root + path, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const verify = await host.fetch(new Request(`https://customer-runner.internal/v1/tasks/${profileId.slice(4)}/verify`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce: "verify-1", imageDigest }),
  }));
  expect(await verify.json()).toMatchObject({ capability: "runner.oci.launch", profileId, imageDigest,
    nonce: "verify-1" });
  const approval = await host.fetch(req("/approval", { nonce: "approval-1" }));
  expect(await approval.json()).toMatchObject({ executionApproved: true, spendingApproved: true,
    approvalId, invocationDigest: digest });
  const opened = await host.fetch(req("/open", ticket));
  expect(opened.status).toBe(201);
  expect(await opened.json()).toMatchObject({ isolation: "single-run", invocationDigest: digest });
  expect(counters().starts).toBe(1);
  expect(counters().alarmAt).toBe(ticket.expiresAt);
  expect((await host.fetch(req("/open", ticket))).status).toBe(409);
  const ready = await host.fetch(new Request(root + "/relay/healthz"));
  expect(ready.status).toBe(200);
  const prepare = () => host.fetch(new Request(root + "/relay/runs/run_1/source-archive/restore", {
    method: "PUT", body: "synthetic archive", headers: { "content-type": "application/octet-stream" },
  }));
  expect((await prepare()).status).toBe(200);
  expect((await prepare()).status).toBe(409);
  const job = { kind: "takosumi.opentofu-run@v1", action: "plan", runId: "run_1",
    requestedAt: Date.now(), request: {
      planRun: { id: "run_1", runnerProfileId: profileId,
        runnerAssignment: { selfManaged: true, connectionBacked: true } },
      runnerProfile: { id: profileId,
        executionEvidenceAuthority: { executorArtifact: { digest: imageDigest } } },
    } };
  expect((await host.fetch(req("/relay/runs/run_1", job))).status).toBe(200);
  expect((await host.fetch(req("/relay/runs/run_1", job))).status).toBe(409);
  const calls = counters().portCalls;
  setRevoked(true);
  expect((await host.fetch(new Request(root + "/relay/healthz"))).status).toBe(503);
  expect(counters().portCalls).toBe(calls);
  expect((await host.fetch(req("/retire", {}))).status).toBe(204);
  expect(counters().destroys).toBe(1);
});

test("private launch authority requires matching owner, host, account and named image before verify", async () => {
  const digest = await stableJsonDigest(invocation);
  const root = `https://customer-runner.internal/v1/tasks/${profileId.slice(4)}`;
  const verify = (mode?: string) => new Request(root + "/verify", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce: crypto.randomUUID(), imageDigest,
      ...(mode ? { launchAuthority: mode } : {}) }) });
  const valid = setup({ privateAuthority: true });
  expect((await valid.host.fetch(verify())).status).toBe(403);
  const response = await valid.host.fetch(verify("private-container-host-v1"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ launchAuthority: "private-container-host-v1",
    capability: "runner.oci.launch", profileId, imageDigest,
    accountId: "a".repeat(32), imageName: "base" });
  const ticket = { profileId, imageDigest, runId: invocation.runId,
    planRunId: invocation.planRunId, phase: invocation.phase,
    expiresAt: Date.now() + 300_000, approvalDigest: await stableJsonDigest(approvalId) };
  const opened = await valid.host.fetch(new Request(`https://customer-runner.internal/v1/tasks/${digest.slice(7)}/open`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ticket),
  }));
  expect(opened.status).toBe(201);
  expect(valid.counters().starts).toBe(1);
  const downgrade = setup({ privateAuthority: true, ownerDowngrade: true });
  expect((await downgrade.host.fetch(verify("private-container-host-v1"))).status).toBe(403);
  expect(downgrade.counters().starts).toBe(0);
  const taskDowngrade = setup({ privateAuthority: true, taskDowngrade: true });
  expect((await taskDowngrade.host.fetch(verify("private-container-host-v1"))).status).toBe(200);
  expect((await taskDowngrade.host.fetch(new Request(
    `https://customer-runner.internal/v1/tasks/${digest.slice(7)}/approval`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: crypto.randomUUID() }),
    }))).status).toBe(403);
  expect(taskDowngrade.counters().starts).toBe(0);
  const wrongAccount = setup({ privateAuthority: true, wrongAccount: true });
  expect((await wrongAccount.host.fetch(verify("private-container-host-v1"))).status).toBe(503);
  expect(wrongAccount.counters().starts).toBe(0);
  const wrongImage = setup({ privateAuthority: true, wrongImage: true });
  expect((await wrongImage.host.fetch(verify("private-container-host-v1"))).status).toBe(503);
  expect(wrongImage.counters().starts).toBe(0);
});

test("wrong image and missing owner cannot start a Container", async () => {
  const digest = await stableJsonDigest(invocation);
  const root = `https://customer-runner.internal/v1/tasks/${digest.slice(7)}`;
  const ticket = { profileId, imageDigest, runId: "run_1", planRunId: "run_1", phase: "plan",
    expiresAt: Date.now() + 300_000, approvalDigest: await stableJsonDigest(approvalId) };
  const first = setup({ wrongImage: true });
  const request = new Request(root + "/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ticket) });
  expect((await first.host.fetch(request)).status).toBe(503);
  expect(first.counters().starts).toBe(0);
  const second = setup();
  const Host = second.Host;
  const denied = new Host(second.context, { ...second.env, CUSTOMER_RUNNER_OWNER: undefined });
  expect((await denied.fetch(new Request(root + "/approval", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: "x" }) }))).status).toBe(503);
  expect(second.counters().starts).toBe(0);
});

test("alarm after DO recreation destroys the old instance without replay", async () => {
  const fixture = setup();
  const digest = await stableJsonDigest(invocation);
  fixture.rows.set("task", { invocationDigest: digest,
    ticket: { profileId, imageDigest, runId: "run_1", planRunId: "run_1", phase: "plan",
      expiresAt: Date.now() - 1, approvalDigest: await stableJsonDigest(approvalId) },
    status: "active", attempted: ["PUT /runs/run_1/source-archive/restore"], submitted: false });
  (fixture.container as { running: boolean }).running = true;
  const restarted = new fixture.Host(fixture.context, fixture.env);
  await restarted.alarm();
  expect(fixture.counters().destroys).toBe(1);
  expect(fixture.counters().starts).toBe(0);
  expect((fixture.rows.get("task") as { status: string }).status).toBe("retired");
});

test("an unanswered Apply mutation cannot be retired or replayed before its alarm", async () => {
  const fixture = setup();
  const digest = await stableJsonDigest(invocation);
  const expiresAt = Date.now() + 100_000;
  fixture.rows.set("task", { invocationDigest: digest,
    ticket: { profileId, imageDigest, runId: "run_2", planRunId: "run_1", phase: "apply",
      expiresAt, approvalDigest: await stableJsonDigest(approvalId) },
    status: "active", attempted: ["POST /runs/run_2"], submitted: true, answered: false });
  (fixture.container as { running: boolean }).running = true;
  const root = `https://customer-runner.internal/v1/tasks/${digest.slice(7)}`;
  expect((await fixture.host.fetch(new Request(root + "/retire", { method: "POST" }))).status).toBe(409);
  expect(fixture.counters().destroys).toBe(0);
  fixture.rows.set("task", { ...(fixture.rows.get("task") as object),
    ticket: { profileId, imageDigest, runId: "run_2", planRunId: "run_1", phase: "apply",
      expiresAt: Date.now() - 1, approvalDigest: await stableJsonDigest(approvalId) } });
  await fixture.host.alarm();
  expect(fixture.counters().destroys).toBe(1);
});

test("existing private Worker verify and approval clients interoperate without auto-start", async () => {
  const fixture = setup();
  const statuses: Array<{ status: number; contentType: string | null }> = [];
  const client = { async fetch(request: Request) {
    const response = await fixture.host.fetch(request);
    statuses.push({ status: response.status, contentType: response.headers.get("content-type") });
    return response;
  } };
  const remote = { origin: "https://customer-runner.internal", client, profileId, imageDigest,
    contextForRun: async () => { throw new Error("not used"); } };
  const enrolled = enrolledRemoteConnection({} as never, remote);
  const verified = await enrolled.launchVerifier.verify();
  expect(statuses).toEqual([{ status: 200, contentType: "application/json" }]);
  expect(verified).toBe(true);
  const authorize = remoteRunnerApproval({ origin: remote.origin, client });
  const approval = await authorize(invocation, { runLease: { runId: invocation.runId, leaseToken: "synthetic" },
    deadlineAt: Date.now() + 5_000 } as never);
  expect(approval).toMatchObject({ executionApproved: true, spendingApproved: true, approvalId });
  expect(fixture.counters().starts).toBe(0);
  expect(fixture.counters().portCalls).toBe(0);
  expect((await fixture.host.fetch(new Request("https://customer-runner.internal/v1/other"))).status).toBe(404);
  expect((await fixture.host.fetch(new Request("https://external.example/v1/tasks/" + "a".repeat(64) + "/verify"))).status).toBe(404);
});

test("private host verifier pins authority mode before enrollment and cannot downgrade", async () => {
  const fixture = setup({ privateAuthority: true });
  const remote = { origin: "https://customer-runner.internal", profileId, imageDigest,
    launchAuthority: "private-container-host-v1" as const,
    accountId: "a".repeat(32), imageName: "base",
    client: { fetch: (request: Request) => fixture.host.fetch(request) },
    contextForRun: async () => { throw new Error("not used"); } };
  const enrolled = enrolledRemoteConnection({} as never, remote);
  expect(enrolled.launchVerifier.verifyBeforeRegistration).toBe(true);
  expect(await enrolled.launchVerifier.verify()).toBe(true);
  expect(await enrolledRemoteConnection({} as never,
    { ...remote, accountId: "b".repeat(32) }).launchVerifier.verify()).toBe(false);
  expect(await enrolledRemoteConnection({} as never,
    { ...remote, imageName: "other" }).launchVerifier.verify()).toBe(false);
  expect(await enrolledRemoteConnection({} as never,
    { ...remote, launchAuthority: undefined, accountId: undefined,
      imageName: undefined }).launchVerifier.verify()).toBe(false);
  const revoked = setup({ privateAuthority: true, ownerDowngrade: true });
  expect(await enrolledRemoteConnection({} as never,
    { ...remote, client: { fetch: (request: Request) => revoked.host.fetch(request) } })
    .launchVerifier.verify()).toBe(false);
  expect(fixture.counters().starts + revoked.counters().starts).toBe(0);
});

test("owner nonce mismatch or expired approval fails before Container access", async () => {
  const mismatch = setup({ wrongNonce: true });
  const digest = await stableJsonDigest(invocation);
  const root = `https://customer-runner.internal/v1/tasks/${digest.slice(7)}`;
  const request = () => new Request(root + "/approval", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: crypto.randomUUID() }) });
  expect((await mismatch.host.fetch(request())).status).toBe(503);
  const expired = setup({ expired: true });
  expect((await expired.host.fetch(request())).status).toBe(503);
  expect(mismatch.counters().starts + expired.counters().starts).toBe(0);
});

test("compatibility archive digest is checked before the Container port and approval is re-read", async () => {
  const archive = new TextEncoder().encode("approved source archive");
  const digestBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", archive));
  const archiveDigest = "sha256:" + Array.from(digestBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const taskInvocation: ConnectionRunnerInvocation = { ...invocation, phase: "compatibility_check",
    sourceId: "source_1", sourceSnapshotId: "snapshot_1",
    sourceArchiveRef: "scope/snapshots/source.tar", sourceArchiveDigest: archiveDigest,
    modulePath: ".", requireProviderMirror: false, installPlanId: "install_1" };
  const fixture = setup({ taskInvocation });
  const digest = await stableJsonDigest(taskInvocation);
  const ticket = { profileId, imageDigest, runId: "run_1", planRunId: "run_1",
    phase: "compatibility_check", expiresAt: Date.now() + 300_000,
    approvalDigest: await stableJsonDigest(approvalId) };
  const root = `https://customer-runner.internal/v1/tasks/${digest.slice(7)}`;
  const opened = await fixture.host.fetch(new Request(root + "/open", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(ticket) }));
  expect(opened.status).toBe(201);
  const before = fixture.counters().portCalls;
  const put = (body: Uint8Array) => fixture.host.fetch(new Request(root + "/relay/runs/run_1/source-archive/restore", {
    method: "PUT", body: new Uint8Array(body), headers: { "content-type": "application/octet-stream" },
  }));
  expect((await put(new TextEncoder().encode("tampered"))).status).toBe(400);
  expect(fixture.counters().portCalls).toBe(before);
  expect((await put(archive)).status).toBe(200);
  expect(fixture.counters().portCalls).toBe(before + 1);
});

test("source sync rejects missing authority and a different source ref before guest access", async () => {
  const source: ConnectionRunnerInvocation = { ...invocation, phase: "source_sync",
    sourceId: "source_1", sourceUrl: "https://example.test/repo.git", sourceRef: "main",
    sourcePath: ".", sourceArchiveRef: "scope/snapshots/archive.tar" };
  const digest = await stableJsonDigest(source);
  const ticket = { profileId, imageDigest, runId: "run_1", planRunId: "run_1",
    phase: "source_sync", expiresAt: Date.now() + 300_000,
    approvalDigest: await stableJsonDigest(approvalId) };
  const root = `https://customer-runner.internal/v1/tasks/${digest.slice(7)}`;
  const post = (path: string, value: unknown) => new Request(root + path, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  const missing = setup({ taskInvocation: { ...source, sourceUrl: undefined } });
  expect((await missing.host.fetch(post("/open", ticket))).status).toBe(503);
  expect(missing.counters().starts).toBe(0);
  const fixture = setup({ taskInvocation: source });
  expect((await fixture.host.fetch(post("/open", ticket))).status).toBe(201);
  const before = fixture.counters().portCalls;
  const envelope = { kind: "takosumi.opentofu-run@v1", action: "source_sync", runId: "run_1",
    requestedAt: Date.now(), request: { action: "source_sync", runId: "run_1",
      source: { url: source.sourceUrl, ref: source.sourceRef, path: source.sourcePath },
      archiveRef: source.sourceArchiveRef } };
  expect((await fixture.host.fetch(post("/relay/runs/run_1", { ...envelope,
    request: { ...envelope.request, source: { ...envelope.request.source, ref: "unapproved" } },
  }))).status).toBe(400);
  expect(fixture.counters().portCalls).toBe(before);
  expect((await fixture.host.fetch(post("/relay/runs/run_1", envelope))).status).toBe(200);
});

test("provider lock restore is limited to Apply/Destroy task paths and marker follows the reviewed lock", async () => {
  const digestValue = `sha256:${"c".repeat(64)}`;
  for (const phase of ["apply", "destroy"] as const) for (const privateFiles of [false, true]) {
    const applyInvocation: ConnectionRunnerInvocation = {
      ...invocation, runId: `${phase}_${privateFiles ? "private" : "ordinary"}_1`,
      planRunId: "plan_1", phase,
    };
    const fixture = setup({ taskInvocation: applyInvocation });
    const invocationDigest = await stableJsonDigest(applyInvocation);
    const ticket = { profileId, imageDigest, runId: applyInvocation.runId,
      planRunId: applyInvocation.planRunId, phase: applyInvocation.phase,
      expiresAt: Date.now() + 300_000, approvalDigest: await stableJsonDigest(approvalId) };
    const root = `https://customer-runner.internal/v1/tasks/${invocationDigest.slice(7)}`;
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(root + path, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    expect((await fixture.host.fetch(post("/open", ticket))).status).toBe(201);
    const guestRunId = privateFiles ? applyInvocation.runId : applyInvocation.planRunId;
    const restorePath = `/relay/runs/${guestRunId}/provider-lockfile/restore`;
    expect((await fixture.host.fetch(new Request(root + restorePath, { method: "PUT",
      headers: { "content-type": "application/vnd.opentofu.lock.hcl" }, body: "lock-bytes" }))).status).toBe(200);
    const envelope = { kind: "takosumi.opentofu-run@v1", action: phase, runId: guestRunId,
      requestedAt: Date.now(), request: {
        planRun: { id: "plan_1", runnerProfileId: profileId, operation: phase === "destroy" ? "destroy" : "create",
          runnerAssignment: { selfManaged: true, connectionBacked: true },
          providerLockDigest: digestValue,
          providerLockArtifact: { kind: "object-storage", digest: digestValue } },
        runnerProfile: { id: profileId, executionEvidenceAuthority: { executorArtifact: { digest: imageDigest } } },
        applyRun: { id: applyInvocation.runId, planRunId: "plan_1", runnerProfileId: profileId,
          operation: phase === "destroy" ? "destroy" : "create" },
        ...(privateFiles ? { privateRunFiles: [{ slot: "checkpoint" }] } : {}),
      } };
    const proxiedSubmit = (marker: string | undefined) => {
      const request = post(`/relay/runs/${guestRunId}`, envelope,
        marker ? { "x-takosumi-provider-lock-restore-digest": marker } : {});
      const headers = remoteRunnerRelayHeaders(request, phase, `/runs/${guestRunId}`);
      return fixture.host.fetch(new Request(request.url, {
        method: request.method, headers, body: JSON.stringify(envelope),
      }));
    };
    const beforeMismatch = fixture.counters().portCalls;
    expect((await proxiedSubmit(undefined)).status).toBe(400);
    expect(fixture.counters().portCalls).toBe(beforeMismatch);
    const mismatched = await proxiedSubmit(`sha256:${"d".repeat(64)}`);
    expect(mismatched.status).toBe(400);
    expect(fixture.counters().portCalls).toBe(beforeMismatch);
    const accepted = await proxiedSubmit(digestValue);
    expect(accepted.status).toBe(200);
    expect(fixture.portRequests.at(-1)).toEqual({ path: `/runs/${guestRunId}`, method: "POST", lockDigest: digestValue });
  }
  const withMarker = (phase: ConnectionRunnerInvocation["phase"], method: string, path: string) =>
    remoteRunnerRelayHeaders(new Request(`https://opentofu-runner.internal${path}`, {
      method, headers: { "x-takosumi-provider-lock-restore-digest": digestValue },
    }), phase, path);
  for (const phase of ["plan", "source_sync", "compatibility_check"] as const)
    expect(() => withMarker(phase, "POST", "/runs/run_1")).toThrow("Private Runner task unavailable");
  expect(() => withMarker("apply", "PUT", "/runs/run_1/provider-lockfile/restore"))
    .toThrow("Private Runner task unavailable");
  const plan = setup();
  const planDigest = await stableJsonDigest(invocation);
  const ticket = { profileId, imageDigest, runId: invocation.runId, planRunId: invocation.planRunId,
    phase: invocation.phase, expiresAt: Date.now() + 300_000, approvalDigest: await stableJsonDigest(approvalId) };
  const root = `https://customer-runner.internal/v1/tasks/${planDigest.slice(7)}`;
  expect((await plan.host.fetch(new Request(root + "/open", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(ticket) }))).status).toBe(201);
  expect((await plan.host.fetch(new Request(root + "/relay/runs/run_1/provider-lockfile/restore", {
    method: "PUT", headers: { "content-type": "application/vnd.opentofu.lock.hcl" }, body: "lock-bytes",
  }))).status).toBe(404);
});
