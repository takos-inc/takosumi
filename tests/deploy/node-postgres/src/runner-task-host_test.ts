import { test, expect } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { runnerTaskHandler, reconcileRunnerTasks } from "../../../../deploy/node-postgres/src/runner-task-host.ts";
import { createRunnerTaskApprovalStore } from "../../../../deploy/node-postgres/src/runner-task-approvals.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import type { ConnectionRunnerInvocation } from "../../../../core/domains/deploy-control/connection_runner.ts";
import { createHash } from "node:crypto";

const imageDigest = "sha256:" + "a".repeat(64);
const profileId = "oci-" + "b".repeat(64);
const containerId = "c".repeat(64);
const key = "d".repeat(64);
const ticket = () => ({ profileId, imageDigest, runId: "apply", planRunId: "plan", phase: "apply",
  expiresAt: Date.now()+60_000, approvalDigest: "sha256:"+"e".repeat(64) });
const job = {
  kind: "takosumi.opentofu-run@v1", runId: "plan", action: "apply", request: {
    planRun: { id: "plan", runnerProfileId: profileId, operation: "create",
      runnerAssignment: { selfManaged: true, connectionBacked: true } },
    applyRun: { id: "apply", planRunId: "plan", runnerProfileId: profileId, operation: "create" },
    runnerProfile: { id: profileId, executionEvidenceAuthority: { executorArtifact: { digest: imageDigest } } },
  },
};
function fixture() {
  const database = new DatabaseSync(":memory:");
  const events: string[] = [];
  const state = { permitted: true, lose: false };
  const create = () => runnerTaskHandler({ database, profileId, imageDigest, capacity: 1,
    async permitted() { return state.permitted; } }, async (_image, _digest, _command, record) => {
    events.push("open");
    record!(containerId);
    return { imageDigest, containerId, async retire() { events.push("retire"); },
      async fetch(req) {
        events.push(new URL(req.url).pathname);
        if (state.lose) throw Error("lost reply");
        return Response.json({ ok: true });
      } };
  });
  const handle = create();
  const send = (action: string, value?: unknown, hash = key, fn = handle) =>
    fn(new Request("https://runner.invalid/v1/tasks/"+hash+"/"+action, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(value) }));
  return { database, events, state, send, create };
}
test("the host pins the profile, rechecks permission, and consumes a single operation across restart", async () => {
  const { database, events, state, send, create } = fixture();
  try {
    for (const patch of [{ imageDigest: "mutable" }, { profileId: "other" }, { expiresAt: Date.now()-1 }])
      expect((await send("open", { ...ticket(), ...patch })).status).toBe(403);
    expect((await send("open", ticket())).status).toBe(201);
    expect((await send("relay/runs/other", job)).status).toBe(409);
    expect((await send("relay/runs/plan", { ...job, action: "destroy" })).status).toBe(400);
    state.permitted = false;
    expect((await send("relay/runs/plan", job)).status).toBe(403);
    state.permitted = true;
    const pair = await Promise.all([send("relay/runs/plan", job), send("relay/runs/plan", job)]);
    expect(pair.map(r=>r.status).sort()).toEqual([200,409]);
    expect((await send("retire")).status).toBe(204);
    const restart = create();
    for (const patch of [{ runId:"different" }, { approvalDigest:"sha256:"+"1".repeat(64) }])
      expect((await send("open", { ...ticket(), ...patch }, "f".repeat(64), restart)).status).toBe(409);
    expect(events).toEqual(["open", "/runs/plan", "retire"]);
  } finally { database.close(); }
});

test("an unanswered mutation holds capacity until finality and exact Docker identity are confirmed", async () => {
  const { database, state, events, send } = fixture();
  try {
    expect((await send("open", ticket())).status).toBe(201);
    state.lose = true;
    await expect(send("relay/runs/plan", job)).rejects.toThrow("lost reply");
    expect((await send("retire")).status).toBe(409);
    expect((await send("relay/runs/plan", job)).status).toBe(409);
    const commands: string[] = [];
    const docker = async (args: string[]) => {
      commands.push(args[1]!);
      if (args[1] === "inspect") return [containerId, "/takosumi-task-"+key, imageDigest, "sha256:"+key,"running"].join("|");
      return containerId;
    };
    expect(await reconcileRunnerTasks(database, async () => false, docker)).toEqual({ removed:0, pending:1 });
    expect(commands).toHaveLength(0);
    expect(await reconcileRunnerTasks(database, async (hash,run,phase) =>
      hash==="sha256:"+key && run==="apply" && phase==="apply", docker)).toEqual({ removed:1, pending:0 });
    expect(commands.at(-1)).toBe("rm");
    expect(events).toEqual(["open","/runs/plan"]);
  } finally { database.close(); }
});

test("startup recovery only releases an unstarted task after the Docker name is absent", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const handle = runnerTaskHandler({ database, profileId, imageDigest, capacity: 1, permitted: async () => true },
      async () => { throw Error("creation unconfirmed"); });
    const request = () => new Request("https://runner.invalid/v1/tasks/"+key+"/open", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ticket()),
    });
    await expect(handle(request())).rejects.toThrow("creation unconfirmed");
    const noDecision = async () => { throw Error("unexpected settlement"); };
    expect(await reconcileRunnerTasks(database, noDecision, async () => containerId))
      .toEqual({ removed:0, pending:1 });
    expect(await reconcileRunnerTasks(database, noDecision, async () => ""))
      .toEqual({ removed:1, pending:0 });
    expect((await handle(request())).status).toBe(409);
  } finally { database.close(); }
});

test("a refused egress setup returns capacity without making the approval reusable", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    let creates = 0;
    const handle = runnerTaskHandler({
      database, profileId, imageDigest, capacity: 1, permitted: async () => true,
      egress: { hostname: "*.example.org", gatewayImage: imageDigest },
    }, async () => { creates++; throw Error("unexpected launch"); });
    const request = () => new Request("https://runner.invalid/v1/tasks/"+key+"/open", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ticket()),
    });
    await expect(handle(request())).rejects.toThrow("egress unavailable");
    expect(database.prepare("select state from runner_tasks").get()?.state).toBe("removed");
    expect((await handle(request())).status).toBe(409);
    expect(creates).toBe(0);
  } finally { database.close(); }
});

test("private verification is nonce-bound, grants no task and honors withdrawal", async () => {
  const { database, send, events } = fixture();
  try {
    let enrolled = true;
    const check = runnerTaskHandler({ database, profileId, imageDigest, capacity: 1,
      enrolled: async () => enrolled, permitted: async () => true }, async () => { throw Error("unexpected launch"); });
    const request = { imageDigest, nonce: crypto.randomUUID() };
    const hash = profileId.slice(4);
    expect((await send("verify", request, hash)).status).toBe(403);
    expect((await send("verify", request, key, check)).status).toBe(403);
    expect((await send("verify", { ...request, imageDigest: "other" }, hash, check)).status).toBe(403);
    expect(await (await send("verify", request, hash, check)).json()).toEqual({
      ...request, profileId, capability: "runner.oci.launch",
    });
    enrolled = false;
    expect((await send("verify", request, hash, check)).status).toBe(403);
    expect((await send("open", ticket(), key, check)).status).toBe(403);
    expect(database.prepare("select * from runner_tasks").all()).toEqual([]);
    expect(events).toEqual([]);
  } finally { database.close(); }
});

test("the same owner decision funds one exact launch and remains revocable before dispatch", async () => {
  const { remoteRunnerApproval } = await import("../../../../worker/src/remote_runner_approval.ts");
  const { stableJsonDigest } = await import("../../../../core/shared/runtime/digest.ts");
  const database = new DatabaseSync(":memory:");
  const invocation = { profileId, imageDigest, runId: "apply", planRunId: "plan", phase: "apply" as const,
    connectionId: "deployment", ownerAccountId: "owner", workspaceId: "workspace",
    connectionRevision: "sha256:" + "a".repeat(64), capsuleId: "app", requestedBy: "member", executorId: "docker" };
  const digest = await stableJsonDigest(invocation);
  const approval = { executionApproved: true, spendingApproved: true, approvalId: "approved-1", expiresAt: Date.now() + 60_000 };
  let enrolled = true, revoked = false, launches = 0, sent = 0;
  const handle = runnerTaskHandler({
    database, profileId, imageDigest, capacity: 1, enrolled: async () => enrolled,
    lookupApproval: async () => revoked ? undefined : { invocation, approval },
  }, async (_image, _digest, _command, record) => {
    launches++;
    record!(containerId);
    return { imageDigest, containerId, async retire() {}, async fetch() { sent++; return Response.json({ ok: true }); } };
  });
  const origin = "https://runner.invalid";
  let reply: Response | undefined;
  const lookup = remoteRunnerApproval({ origin, client: { async fetch(req) {
    expect(req.redirect).toBe("manual");
    expect(new URL(req.url).pathname.endsWith("/approval")).toBeTrue();
    expect(Object.keys(await req.clone().json() as object)).toEqual(["nonce"]);
    const response = await handle(req);
    if (response.ok) reply = response.clone();
    return response;
  } } });
  const control = { runLease: { runId: invocation.runId, leaseToken: "private" } };
  const send = (action: string, data?: unknown) => handle(new Request(origin + "/v1/tasks/" + digest.slice(7) + "/" + action, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  }));
  try {
    for (const change of [{ requestedBy: "other" }, { workspaceId: "other" }, { capsuleId: "other" },
      { connectionRevision: "old" }, { phase: "destroy" as const }])
      await expect(lookup({ ...invocation, ...change }, control)).rejects.toThrow("not admitted");
    enrolled = false;
    await expect(lookup(invocation, control)).rejects.toThrow("not admitted");
    enrolled = true;
    approval.spendingApproved = false;
    await expect(lookup(invocation, control)).rejects.toThrow("not admitted");
    approval.spendingApproved = true;
    expect(await lookup(invocation, control)).toEqual(approval);
    expect(reply?.headers.get("cache-control")).toBe("private, no-store");
    const declined = remoteRunnerApproval({ origin, client: { async fetch(req) {
      const original = await (await handle(req)).json() as object;
      return Response.json({ ...original, spendingApproved: false }, { headers: { "content-type": "application/json" } });
    } } });
    await expect(declined(invocation, control)).rejects.toThrow("not admitted");
    const replay = remoteRunnerApproval({ origin, client: { fetch: async () => reply! } });
    await expect(replay(invocation, control)).rejects.toThrow("not admitted");
    const redirected = remoteRunnerApproval({ origin, client: {
      fetch: async () => new Response(null, { status: 302, headers: { location: "https://other.invalid/approval" } }),
    } });
    await expect(redirected(invocation, control)).rejects.toThrow("not admitted");
    expect(database.prepare("select * from runner_tasks").all()).toEqual([]);
    const issued = { ...ticket(), expiresAt: approval.expiresAt, approvalDigest: await stableJsonDigest(approval.approvalId) };
    for (const change of [{ expiresAt: approval.expiresAt + 1 }, { runId: "other" }, { approvalDigest: digest }])
      expect((await send("open", { ...issued, ...change })).status).toBe(403);
    expect(launches).toBe(0);
    expect((await send("open", issued)).status).toBe(201);
    revoked = true;
    expect((await send("relay/runs/plan", job)).status).toBe(403);
    expect(sent).toBe(0);
    expect((await send("retire")).status).toBe(204);
    revoked = false;
    expect((await send("open", issued)).status).toBe(409);
    expect(launches).toBe(1);
  } finally { database.close(); }
});

test("an expired caller leaves a pinned identity for retirement without starting the container", async () => {
  const database = new DatabaseSync(":memory:");
  const abort = new AbortController();
  let started = false;
  try {
    const handle = runnerTaskHandler({ database, profileId, imageDigest, capacity: 1, permitted: async () => true },
      async (_image, _digest, _command, record) => {
        abort.abort();
        record!(containerId);
        started = true;
        throw Error("unexpected start");
      });
    await expect(handle(new Request("https://runner.invalid/v1/tasks/" + key + "/open", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ticket()), signal: abort.signal,
    }))).rejects.toThrow("opening cancelled");
    expect(started).toBeFalse();
    expect(database.prepare("select container,state from runner_tasks").get()).toMatchObject({container:containerId,state:"starting"});
    expect(await reconcileRunnerTasks(database, async () => false, async () => "")).toEqual({removed:1,pending:0});
  } finally { database.close(); }
});

test("private Docker host approves exact source and compatibility task identities", async () => {
  for (const phase of ["source_sync", "compatibility_check"] as const) {
    const database = new DatabaseSync(":memory:");
    try {
      const runId = phase === "source_sync" ? "ssr_source" : "ccr_compat";
      const archiveRef = `apps/cap_1/sources/src_1/snapshots/${runId}/source.tar.zst`;
      const archiveBody = "synthetic compatibility archive";
      const archiveDigest = "sha256:"+createHash("sha256").update(archiveBody).digest("hex");
      const common = { profileId, imageDigest, runId, planRunId: runId, phase,
        capsuleId: "cap_1", connectionId: "conn_1", connectionRevision: "sha256:"+"2".repeat(64),
        executorId: "docker", ownerAccountId: "owner", requestedBy: "owner", workspaceId: "workspace" };
      const invocation: ConnectionRunnerInvocation = phase === "source_sync"
        ? { ...common, sourceId: "src_1", sourceUrl: "https://example.test/repo.git",
          sourceRef: "main", sourcePath: ".", sourceArchiveRef: archiveRef }
        : { ...common, sourceId: "src_1", sourceSnapshotId: "snap_1",
          sourceArchiveRef: archiveRef, sourceArchiveDigest: archiveDigest,
          modulePath: ".", requireProviderMirror: true, allowedProviders: ["registry.terraform.io/hashicorp/random"],
          installPlanId: "gip_1" };
      const approval = { executionApproved: true, spendingApproved: true,
        approvalId: `approved-${phase}`, expiresAt: Date.now()+60_000 };
      const approvals = createRunnerTaskApprovalStore(database);
      approvals.enroll(profileId, imageDigest);
      if (phase === "source_sync") {
        await expect(approvals.approve({ invocation: { ...invocation, sourceUrl: "" }, approval }))
          .rejects.toThrow();
        await expect(approvals.approve({ invocation: { ...invocation, unapproved: "x" } as ConnectionRunnerInvocation,
          approval })).rejects.toThrow("closed phase schema");
      } else {
        await expect(approvals.approve({ invocation: { ...invocation, sourceArchiveDigest: "other" }, approval }))
          .rejects.toThrow();
        await expect(approvals.approve({ invocation: { ...invocation, requireProviderMirror: undefined }, approval }))
          .rejects.toThrow();
      }
      const summary = await approvals.approve({ invocation, approval });
      const key = (await stableJsonDigest(invocation)).slice(7);
      expect(summary.invocationDigest).toBe("sha256:"+key);
      const events: string[] = [];
      let loseReply = false;
      const handle = runnerTaskHandler({ database, profileId, imageDigest, capacity: 1,
        enrolled: async () => approvals.isEnrolled(profileId, imageDigest),
        lookupApproval: hash => approvals.lookupApproval(hash, { profileId, imageDigest }),
      }, async (_image, _digest, _command, record) => {
        record!(containerId);
        return { imageDigest, containerId, async retire() { events.push("retire"); },
          async fetch(req) {
            events.push(new URL(req.url).pathname);
            if (loseReply && req.method === "POST") throw Error("lost source reply");
            return Response.json({ok:true});
          } };
      });
      const send = (action: string, value?: unknown, method = "POST") =>
        handle(new Request(`https://runner.invalid/v1/tasks/${key}/${action}`, {
          method, ...(method === "GET" ? {} : { headers: { "content-type": "application/json" },
            body: method === "PUT" ? String(value) : JSON.stringify(value) }),
        }));
      const ticket = { profileId, imageDigest, runId, planRunId: runId, phase,
        expiresAt: approval.expiresAt, approvalDigest: await stableJsonDigest(approval.approvalId) };
      expect((await send("open", ticket)).status).toBe(201);
      expect((await send("relay/runs/other", {})).status).toBe(409);
      const installed = { id: "snap_installed", resolvedCommit: "a".repeat(40),
        archiveRef: `workspaces/${invocation.workspaceId}/sources/${invocation.sourceId}/snapshots/snap_installed/source.tar.zst`,
        archiveDigest: "sha256:"+"3".repeat(64), archiveSizeBytes: 1,
        repositoryModules: { status: "ready", scopePath: ".", modules: [] } };
      const request = phase === "source_sync"
        ? { action: "source_sync", runId, source: { url: invocation.sourceUrl,
            ref: invocation.sourceRef, path: invocation.sourcePath }, archiveRef, reuseSnapshot: installed }
        : { sourceArchive: { ref: archiveRef, digest: invocation.sourceArchiveDigest },
            source: { modulePath: "." }, allowedProviders: invocation.allowedProviders };
      const envelope = { kind: "takosumi.opentofu-run@v1", runId,
        action: phase === "source_sync" ? phase : "compatibility_check_mirror_only", request };
      if (phase === "compatibility_check") {
        expect((await send(`relay/runs/${runId}/source-archive/restore`, "tampered", "PUT")).status).toBe(400);
        expect((await send(`relay/runs/${runId}/source-archive/restore`, archiveBody, "PUT")).status).toBe(200);
      }
      expect((await send(`relay/runs/${runId}`, { ...envelope, action: "apply" })).status).toBe(400);
      if (phase === "source_sync") {
        for (const bad of [
          { ...request, source: { ...request.source, url: "https://other.test/repo.git" } },
          { ...request, archiveRef: "apps/other/source.tar.zst" },
          { ...request, reuseSnapshot: { id: "snap_other", resolvedCommit: "a".repeat(40),
            archiveRef: "apps/other/snapshots/snap_other/source.tar.zst",
            archiveDigest: "sha256:"+"3".repeat(64), archiveSizeBytes: 1 } },
          { ...request, reuseSnapshot: { ...installed, repositoryModules: { status: "ready", scopePath: "../other", modules: [] } } },
          { ...request, reuseSnapshot: { ...installed, unreviewed: true } },
        ]) expect((await send(`relay/runs/${runId}`, { ...envelope, request: bad })).status).toBe(400);
      } else {
        for (const bad of [
          { ...request, sourceArchive: { ...request.sourceArchive, digest: "sha256:"+"4".repeat(64) } },
          { ...request, source: { modulePath: "other" } },
          { ...request, allowedProviders: ["registry.terraform.io/other/cloud"] },
        ]) expect((await send(`relay/runs/${runId}`, { ...envelope, request: bad })).status).toBe(400);
        expect((await send(`relay/runs/${runId}`, { ...envelope, action: "compatibility_check" })).status).toBe(400);
      }
      expect((await send(`relay/runs/${runId}`, envelope)).status).toBe(200);
      if (phase === "source_sync") {
        expect((await send(`relay/runs/${runId}/artifacts/source-archive`, undefined, "GET")).status).toBe(200);
      }
      expect((await send("retire")).status).toBe(204);
      expect((await send("open", ticket)).status).toBe(403);
      expect(events).toContain(`/runs/${runId}`);
      const unknownRunId = `${runId}_unknown`;
      const unknownInvocation = { ...invocation, runId: unknownRunId, planRunId: unknownRunId };
      const unknownApproval = { ...approval, approvalId: `approved-${phase}-unknown` };
      await approvals.approve({ invocation: unknownInvocation, approval: unknownApproval });
      const unknownKey = (await stableJsonDigest(unknownInvocation)).slice(7);
      const unknownTicket = { ...ticket, runId: unknownRunId, planRunId: unknownRunId,
        approvalDigest: await stableJsonDigest(unknownApproval.approvalId) };
      const sendUnknown = (action: string, value?: unknown) => handle(new Request(
        `https://runner.invalid/v1/tasks/${unknownKey}/${action}`, { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify(value) }));
      expect((await sendUnknown("open", unknownTicket)).status).toBe(201);
      loseReply = true;
      await expect(sendUnknown(`relay/runs/${unknownRunId}`, { ...envelope, runId: unknownRunId,
        request: phase === "source_sync" ? { ...request, runId: unknownRunId } : request }))
        .rejects.toThrow("lost source reply");
      if (phase === "source_sync") expect((await sendUnknown("retire")).status).toBe(204);
      else {
        const docker = async (args: string[]) => args[1] === "inspect"
          ? [containerId, "/takosumi-task-"+unknownKey, imageDigest,
              "sha256:"+unknownKey, "running"].join("|") : containerId;
        expect(await reconcileRunnerTasks(database, async () => { throw Error("read-only task needed mutation finality"); }, docker))
          .toEqual({ removed:1, pending:0 });
      }
      expect((await sendUnknown("open", unknownTicket)).status).toBe(403);
    } finally { database.close(); }
  }
});

test("delegated mTLS owner approval is opt-in, exact-target and replay fenced", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const approvals = createRunnerTaskApprovalStore(database);
    approvals.enroll(profileId, imageDigest);
    const target = { connectionId: "conn_owner", connectionRevision: "sha256:"+"2".repeat(64),
      ownerAccountId: "owner", workspaceId: "workspace", executorId: "docker" };
    const invocation: ConnectionRunnerInvocation = { ...target, profileId, imageDigest,
      runId: "plan_delegated", planRunId: "plan_delegated", phase: "plan",
      capsuleId: "cap_owner", requestedBy: "owner" };
    const approval = { executionApproved: true, spendingApproved: true,
      approvalId: "customer-approved-once", expiresAt: Date.now()+60_000 };
    const hash = (await stableJsonDigest(invocation)).slice(7);
    const policy = { database, profileId, imageDigest, capacity: 1,
      enrolled: async () => approvals.isEnrolled(profileId,imageDigest),
      lookupApproval: (digest: string) => approvals.lookupApproval(digest,{profileId,imageDigest}),
      delegatedApproval: { target, approve: (input: { invocation: ConnectionRunnerInvocation; approval: typeof approval }) => approvals.approve(input) } };
    const handle = runnerTaskHandler(policy, async (_image,_digest,_command,record) => {
      record!(containerId);
      return { imageDigest, containerId, async retire() {}, async fetch() { return Response.json({ok:true}); } };
    });
    const send = (path: string, body: object, fn = handle) => fn(new Request(
      `https://runner.invalid/v1/tasks/${hash}/${path}`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    const nonce = crypto.randomUUID();
    const body = { nonce, invocation, approval };
    const manual = runnerTaskHandler({ database, profileId, imageDigest, capacity: 1,
      enrolled: policy.enrolled, lookupApproval: policy.lookupApproval });
    expect((await send("approve",body,manual)).status).toBe(403);
    expect((await send("approve",{ ...body, invocation: { ...invocation, connectionId: "other" } })).status).toBe(403);
    expect((await send("approve",{ ...body, invocation: { ...invocation, connectionRevision: "sha256:"+"3".repeat(64) } })).status).toBe(403);
    expect((await send("approve",{ ...body, invocation: { ...invocation, requestedBy: "other" } })).status).toBe(403);
    expect((await send("approve",body)).status).toBe(201);
    expect((await send("approve",body)).status).toBe(200);
    expect((await send("approve",{ ...body, approval: { ...approval, approvalId: "other" } })).status).toBe(409);
    expect((await send("approval",{nonce})).status).toBe(200);
    const ticket = { profileId,imageDigest,runId:invocation.runId,planRunId:invocation.planRunId,
      phase:"plan",expiresAt:approval.expiresAt,approvalDigest:await stableJsonDigest(approval.approvalId) };
    expect((await send("open",ticket)).status).toBe(201);
    expect((await send("approve",body)).status).toBe(200);
    expect((await send("retire",{})).status).toBe(204);
    expect((await send("approve",body)).status).toBe(409);
    const pending = { ...invocation,runId:"plan_pending",planRunId:"plan_pending" };
    const pendingDigest = await stableJsonDigest(pending);
    await approvals.approve({ invocation:pending, approval:{ ...approval,
      approvalId:"pending-approval" } });
    expect(await approvals.lookupApproval(pendingDigest,{profileId,imageDigest})).toBeDefined();
    approvals.withdraw(profileId);
    expect((await send("approval",{nonce})).status).toBe(403);
    approvals.enroll(profileId,imageDigest);
    expect(await approvals.lookupApproval(pendingDigest,{profileId,imageDigest})).toBeUndefined();
    expect(approvals.inspect(pendingDigest)?.status).toBe("revoked");
  } finally { database.close(); }
});
