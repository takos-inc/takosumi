import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { createRunnerTaskApprovalStore } from "../../../../deploy/node-postgres/src/runner-task-approvals.ts";
import {
  openRunnerHostDatabase,
  parseRunnerTaskHostServeConfig,
  runRunnerTaskHostCli,
  startRunnerTaskHost,
} from "../../../../deploy/node-postgres/src/runner-task-host-cli.ts";

if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("standalone runner task host CLI enforces startup reconciliation, persistent approvals, mTLS, and graceful shutdown", async () => {
    const built = await Bun.build({
      entrypoints: [fileURLToPath(import.meta.url)],
      target: "node",
      format: "esm",
      external: ["bun:test"],
    });
    assert(built.success && built.outputs.length === 1);
    const cliBuilt = await Bun.build({
      entrypoints: [resolve(import.meta.dir, "../../../../deploy/node-postgres/src/runner-task-host-cli.ts")],
      target: "node",
      format: "esm",
    });
    assert(cliBuilt.success && cliBuilt.outputs.length === 1);
    const scratch = mkdtempSync(join(tmpdir(), "runner-host-cli-test-"));
    try {
      const cliPath = join(scratch, "runner-task-host-cli.mjs");
      writeFileSync(cliPath, await cliBuilt.outputs[0]!.text());
      execFileSync("node", ["--input-type=module"], {
        input: await built.outputs[0]!.text(),
        env: { ...process.env, RUNNER_HOST_CLI_BUNDLE: cliPath },
        timeout: 30_000,
        stdio: ["pipe", "ignore", "inherit"],
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 35_000);
} else {
  const dir = mkdtempSync(join(tmpdir(), "runner-host-e2e-"));
  try {
    await runAll(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runAll(dir: string) {
  const imageDigest = "sha256:" + "a".repeat(64);
  const profileId = "oci-" + "b".repeat(64);
  const containerId = "c".repeat(64);
  const orphanContainerId = "d".repeat(64);
  const unsettledContainerId = "e".repeat(64);
  const dbPath = join(dir, "state", "runner-host.sqlite");

  function createCert(name: string) {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
        "-nodes", "-days", "1", "-subj", "/CN=" + name,
        "-addext", "subjectAltName=IP:127.0.0.1",
        "-keyout", join(dir, name + ".key"),
        "-out", join(dir, name + ".crt"),
      ],
      { stdio: "ignore" },
    );
    return {
      keyPath: join(dir, name + ".key"),
      certPath: join(dir, name + ".crt"),
      key: readFileSync(join(dir, name + ".key"), "utf8"),
      cert: readFileSync(join(dir, name + ".crt"), "utf8"),
    };
  }

  const serverCert = createCert("server");
  const clientCert = createCert("client");
  const rogueCert = createCert("rogue");
  const caPath = join(dir, "ca.crt");
  writeFileSync(caPath, clientCert.cert + rogueCert.cert);
  const clientPin = new X509Certificate(clientCert.cert).fingerprint256.replaceAll(":", "").toLowerCase();
  const origin = "https://runner-host.invalid:8443";

  const invocation = {
    profileId,
    imageDigest,
    runId: "plan-1",
    planRunId: "plan-1",
    phase: "plan" as const,
    connectionId: "conn-1",
    ownerAccountId: "acct-1",
    workspaceId: "ws-1",
    connectionRevision: "sha256:" + "1".repeat(64),
    capsuleId: "cap-1",
    requestedBy: "acct-1",
    executorId: "docker-local",
  };
  const invocationDigest = await stableJsonDigest(invocation);

  const revokedInvocation = { ...invocation, runId: "plan-2", planRunId: "plan-2" };
  const revokedDigest = await stableJsonDigest(revokedInvocation);

  const invocationFile = join(dir, "invocation.json");
  writeFileSync(invocationFile, JSON.stringify(invocation));
  const revokedFile = join(dir, "revoked-invocation.json");
  writeFileSync(revokedFile, JSON.stringify(revokedInvocation));

  // 1. Approval store & CLI commands (approve, duplicate reject, inspect, revoke, persist across reopen)
  {
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: () => {} };

    assert.equal(
      await runRunnerTaskHostCli(
        ["enroll", "--db", dbPath, "--profile-id", profileId, "--image-digest", imageDigest],
        io,
      ),
      0,
    );
    assert.equal(
      await runRunnerTaskHostCli(
        [
          "approve", "--db", dbPath, "--invocation-file", invocationFile,
          "--approval-id", "appr-1", "--ttl-seconds", "300",
        ],
        io,
      ),
      0,
    );
    // Rejects duplicate invocation or reused approvalId.
    await assert.rejects(
      runRunnerTaskHostCli(
        [
          "approve", "--db", dbPath, "--invocation-file", invocationFile,
          "--approval-id", "appr-other", "--ttl-seconds", "300",
        ],
        io,
      ),
      /already exists/,
    );
    assert.equal(
      await runRunnerTaskHostCli(
        [
          "approve", "--db", dbPath, "--invocation-file", revokedFile,
          "--approval-id", "appr-2", "--ttl-seconds", "300",
        ],
        io,
      ),
      0,
    );
    assert.equal(
      await runRunnerTaskHostCli(
        ["revoke", "--db", dbPath, "--invocation-digest", revokedDigest],
        io,
      ),
      0,
    );
    // Re-approving a revoked invocation must fail closed.
    await assert.rejects(
      runRunnerTaskHostCli(
        [
          "approve", "--db", dbPath, "--invocation-file", revokedFile,
          "--approval-id", "appr-3", "--ttl-seconds", "300",
        ],
        io,
      ),
      /already exists/,
    );
    out.length = 0;
    assert.equal(
      await runRunnerTaskHostCli(["inspect", "--db", dbPath, "--invocation-digest", invocationDigest], io),
      0,
    );
    const inspected = JSON.parse(out.join("")).approval;
    assert.equal(inspected.status, "approved");
    assert.equal(inspected.consumed, false);
    assert.equal(inspected.approvalId, "appr-1");

    // 1b. CLI strict flag validation, numeric parsing, TTL upper bound, and runId regex.
    for (const badArgs of [
      ["enroll", "--db", dbPath, "--profile", profileId, "--image-digest", imageDigest],
      ["serve", "--db", dbPath, "--egress-hostname", "api.example.com"],
      ["reconcile", "--db", dbPath, "--settled", "x"],
      ["approve", "--db", dbPath, "--invocation-file", invocationFile, "--approval-id", "appr-x", "--ttl-seconds="],
      ["approve", "--db", dbPath, "--invocation-file", invocationFile, "--approval-id", "appr-x", "--ttl-seconds", "10.5"],
      ["approve", "--db", dbPath, "--invocation-file", invocationFile, "--approval-id", "appr-x", "--expires-at", String(Date.now() + 86_401 * 1000)],
      ["list", "--db", dbPath, "--unknown", "1"],
    ]) {
      await assert.rejects(runRunnerTaskHostCli(badArgs, io), TypeError);
    }

    // Empty --port= or empty env port/capacity must fail closed (never coerce to 0).
    const baseServeFlags = new Map<string, readonly string[]>([
      ["origin", [origin]],
      ["db", [dbPath]],
      ["profile-id", [profileId]],
      ["image-digest", [imageDigest]],
      ["cert", [serverCert.certPath]],
      ["key", [serverCert.keyPath]],
      ["ca", [caPath]],
      ["client-cert-sha256", [clientPin]],
    ]);
    assert.throws(
      () => parseRunnerTaskHostServeConfig(new Map([...baseServeFlags, ["port", [""]]]), {}),
      /Invalid --port/,
    );
    assert.throws(
      () => parseRunnerTaskHostServeConfig(baseServeFlags, { TAKOSUMI_RUNNER_HOST_PORT: "" }),
      /Invalid --port/,
    );
    assert.throws(
      () => parseRunnerTaskHostServeConfig(baseServeFlags, { TAKOSUMI_RUNNER_HOST_CAPACITY: "" }),
      /Invalid --capacity/,
    );
    assert.throws(
      () => parseRunnerTaskHostServeConfig(new Map([...baseServeFlags, ["unknown-flag", ["1"]]]), {}),
      /Unknown flag --unknown-flag/,
    );
    const delegated = new Map([...baseServeFlags,
      ["delegate-control-approvals", ["true"]], ["owner-account-id", ["owner"]],
      ["workspace-id", ["workspace"]], ["connection-id", ["conn_owner"]],
      ["connection-revision", ["sha256:"+"2".repeat(64)]], ["executor-id", ["docker"]],
    ] as [string, readonly string[]][]);
    assert.deepEqual(parseRunnerTaskHostServeConfig(delegated, {}).delegatedApproval, {
      ownerAccountId: "owner", workspaceId: "workspace", connectionId: "conn_owner",
      connectionRevision: "sha256:"+"2".repeat(64), executorId: "docker",
    });
    assert.throws(() => parseRunnerTaskHostServeConfig(new Map([...baseServeFlags,
      ["delegate-control-approvals", ["true"]]]), {}), /exact customer target/);
    assert.throws(() => parseRunnerTaskHostServeConfig(new Map([...baseServeFlags,
      ["owner-account-id", ["owner"]]]), {}), /exact customer target/);
    const multiEgress = parseRunnerTaskHostServeConfig(new Map([...baseServeFlags,
      ["egress-host", ["github.com","registry.opentofu.org","releases.hashicorp.com"]],
      ["egress-gateway-image", [imageDigest]],
    ]), {});
    assert.deepEqual(multiEgress.egress, { hostnames:["github.com","registry.opentofu.org","releases.hashicorp.com"],
      gatewayImage:imageDigest });
    assert.throws(() => parseRunnerTaskHostServeConfig(new Map([...baseServeFlags,
      ["egress-host", ["github.com","metadata.internal"]],
      ["egress-gateway-image", [imageDigest]],
    ]), {}), /egress/);

    // Invalid runId characters (like ':' or '/') rejected by approval store to match runner-task-host.
    {
      const badRunDb = openRunnerHostDatabase(dbPath);
      try {
        // SQLite DB file should be restricted to owner-only 0600 permissions.
        assert.equal(statSync(dbPath).mode & 0o777, 0o600);
        const store = createRunnerTaskApprovalStore(badRunDb);
        await assert.rejects(
          store.approve({
            invocation: { ...invocation, runId: "plan:bad/1", planRunId: "plan:bad/1" },
            approval: {
              executionApproved: true,
              spendingApproved: true,
              approvalId: "appr-bad-run",
              expiresAt: Date.now() + 60_000,
            },
          }),
          /Invalid runId/,
        );
      } finally {
        badRunDb.close();
      }
    }

    // Seed two pre-existing orphaned rows in runner_tasks to prove pre-listen reconciliation:
    // - one unstarted orphan ('starting') that MUST be reclaimed before listen
    // - one dispatched 'apply' whose finality is unknown (settled => false) that MUST stay pending
    const db = openRunnerHostDatabase(dbPath);
    try {
      const store = createRunnerTaskApprovalStore(db);
      assert.equal(store.isEnrolled(profileId, imageDigest), true);
      assert.equal(await store.lookupApproval(revokedDigest), undefined);
      const valid = await store.lookupApproval(invocationDigest);
      assert.equal(valid?.approval.approvalId, "appr-1");

      const orphanDigest = "sha256:" + "8".repeat(64);
      const unsettledDigest = "sha256:" + "9".repeat(64);
      db.prepare(`insert into runner_tasks(invocation,approval,run,image,phase,expires,state,container)
        values(?,?,?,?,?,?,?,?)`).run(
        orphanDigest, "sha256:" + "3".repeat(64), "orphan-run", imageDigest, "plan",
        Date.now() + 60_000, "starting", orphanContainerId,
      );
      db.prepare(`insert into runner_tasks(invocation,approval,run,image,phase,expires,state,container)
        values(?,?,?,?,?,?,?,?)`).run(
        unsettledDigest, "sha256:" + "4".repeat(64), "apply-uncertain", imageDigest, "apply",
        Date.now() + 60_000, "dispatched", unsettledContainerId,
      );
    } finally {
      db.close();
    }
  }

  // 2. Startup reconciliation MUST happen BEFORE HTTPS listener opens, then enforce mTLS & approvals.
  const timeline: string[] = [];
  const dockerCalls: string[][] = [];
  const orphanDigest = "sha256:" + "8".repeat(64);
  const dockerCommand = async (args: string[]) => {
    dockerCalls.push(args);
    timeline.push("docker:" + args[0] + ":" + args[1]);
    if (args[0] === "container" && args[1] === "ls") {
      return args.some((a) => a.includes(orphanDigest.slice(7))) ? orphanContainerId : "";
    }
    if (args[0] === "container" && args[1] === "inspect") {
      return [
        orphanContainerId,
        "/takosumi-task-" + orphanDigest.slice(7),
        imageDigest,
        orphanDigest,
        "created",
      ].join("|");
    }
    if (args[0] === "container" && args[1] === "rm") {
      return orphanContainerId;
    }
    return "";
  };

  let launchCount = 0;
  const host = await startRunnerTaskHost(
    {
      origin,
      listenHost: "127.0.0.1",
      listenPort: 0,
      dbPath,
      profileId,
      imageDigest,
      capacity: 2, // 1 slot occupied by unsettled apply + 1 slot free after orphan reclaimed
      certPath: serverCert.certPath,
      keyPath: serverCert.keyPath,
      caPath,
      clientCertificateSha256: clientPin,
    },
    {
      dockerCommand,
      log: (event) => timeline.push(String(event.event)),
      createTask: async (_img, _inv, _cmd, onCreated) => {
        launchCount++;
        onCreated?.(containerId);
        return {
          imageDigest,
          containerId,
          async retire() {
            timeline.push("task:retire");
          },
          async fetch(req) {
            timeline.push("task:fetch:" + new URL(req.url).pathname);
            return Response.json({ status: "succeeded" });
          },
        };
      },
    },
  );

  function sendMtls(
    port: number,
    path: string,
    body: unknown,
    creds: { cert?: string; key?: string } = clientCert,
  ) {
    return new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          ca: serverCert.cert,
          cert: creds.cert,
          key: creds.key,
          servername: "",
          agent: false,
          headers: {
            host: new URL(origin).host,
            ...(payload !== undefined ? { "content-type": "application/json" } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", rejectReq);
          res.on("end", () =>
            resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      req.on("error", rejectReq);
      req.end(payload);
    });
  }

  try {
    // Verify reconciliation finished BEFORE listening.
    assert.deepEqual(host.reconciled, { removed: 1, pending: 1 });
    assert.ok(timeline.indexOf("runner_task_host.reconciled") < timeline.indexOf("runner_task_host.listening"));
    assert.ok(dockerCalls.some((args) => args[0] === "container" && args[1] === "rm" && args.includes(orphanContainerId)));

    const port = host.address.port;

    // Rogue client certificate rejected with 403.
    const rogueRes = await sendMtls(
      port,
      `/v1/tasks/${profileId.slice(4)}/verify`,
      { imageDigest, nonce: crypto.randomUUID() },
      rogueCert,
    );
    assert.equal(rogueRes.status, 403);

    // Pinned client cert verifies active enrollment.
    const verifyNonce = crypto.randomUUID();
    const verifyRes = await sendMtls(
      port,
      `/v1/tasks/${profileId.slice(4)}/verify`,
      { imageDigest, nonce: verifyNonce },
    );
    assert.equal(verifyRes.status, 200);
    assert.deepEqual(JSON.parse(verifyRes.body), {
      capability: "runner.oci.launch",
      profileId,
      imageDigest,
      nonce: verifyNonce,
    });

    // Unapproved & revoked invocations rejected with 403.
    const missingDigest = "sha256:" + "7".repeat(64);
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${missingDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      403,
    );
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${revokedDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      403,
    );

    // Approved invocation returns nonce-bound launch approval.
    const apprNonce = crypto.randomUUID();
    const apprRes = await sendMtls(port, `/v1/tasks/${invocationDigest.slice(7)}/approval`, { nonce: apprNonce });
    assert.equal(apprRes.status, 200);
    const apprBody = JSON.parse(apprRes.body);
    assert.equal(apprBody.nonce, apprNonce);
    assert.equal(apprBody.approvalId, "appr-1");
    assert.equal(apprBody.invocationDigest, invocationDigest);

    // Open -> submit plan job -> retire succeeds once.
    const openTicket = {
      profileId,
      imageDigest,
      runId: invocation.runId,
      planRunId: invocation.planRunId,
      phase: invocation.phase,
      expiresAt: apprBody.expiresAt,
      approvalDigest: await stableJsonDigest(apprBody.approvalId),
    };
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${invocationDigest.slice(7)}/open`, openTicket)).status,
      201,
    );
    const job = {
      kind: "takosumi.opentofu-run@v1",
      runId: invocation.runId,
      action: "plan",
      request: {
        planRun: {
          id: invocation.planRunId,
          runnerProfileId: profileId,
          operation: "create",
          runnerAssignment: { selfManaged: true, connectionBacked: true },
        },
        runnerProfile: {
          id: profileId,
          executionEvidenceAuthority: { executorArtifact: { digest: imageDigest } },
        },
      },
    };
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${invocationDigest.slice(7)}/relay/runs/${invocation.runId}`, job)).status,
      200,
    );
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${invocationDigest.slice(7)}/retire`, undefined)).status,
      204,
    );
    assert.equal(launchCount, 1);

    // Once consumed, /approval MUST fail closed (403) and consumedAt MUST survive runner_tasks pruning.
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${invocationDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      403,
    );
    const consumedSummary = host.approvalStore.inspect(invocationDigest);
    assert.equal(consumedSummary?.consumed, true);
    assert.equal(typeof consumedSummary?.consumedAt, "number");
    assert.equal(consumedSummary?.taskState, "removed");

    // Even if runner_tasks rows are manually pruned, consumed_at stays durable and prevents reuse.
    host.database.prepare("delete from runner_tasks where invocation=?").run(invocationDigest);
    assert.equal(await host.approvalStore.lookupApproval(invocationDigest), undefined);
    assert.equal(host.approvalStore.inspect(invocationDigest)?.consumed, true);
    assert.equal(
      (await sendMtls(port, `/v1/tasks/${invocationDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      403,
    );
  } finally {
    await host.close();
  }

  // 3. Restart on the same SQLite DB: consumed approval stays consumed, live withdraw works immediately.
  const freshInvocation = { ...invocation, runId: "plan-3", planRunId: "plan-3" };
  const freshDigest = await stableJsonDigest(freshInvocation);
  const restarted = await startRunnerTaskHost(
    {
      origin,
      listenHost: "127.0.0.1",
      listenPort: 0,
      dbPath,
      profileId,
      imageDigest,
      capacity: 2,
      certPath: serverCert.certPath,
      keyPath: serverCert.keyPath,
      caPath,
      clientCertificateSha256: clientPin,
    },
    { dockerCommand: async () => "", log: () => {} },
  );
  try {
    assert.equal(restarted.reconciled.pending, 1);
    assert.equal(
      (await sendMtls(restarted.address.port, `/v1/tasks/${invocationDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      403,
    );
    // Approve fresh invocation via store and verify it is accepted until withdrawn.
    await restarted.approvalStore.approve({
      invocation: freshInvocation,
      approval: {
        executionApproved: true,
        spendingApproved: true,
        approvalId: "appr-fresh",
        expiresAt: Date.now() + 60_000,
      },
    });
    assert.equal(
      (await sendMtls(restarted.address.port, `/v1/tasks/${freshDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      200,
    );
    // Withdraw enrollment externally via CLI while server is running -> immediate 403.
    assert.equal(
      await runRunnerTaskHostCli(["withdraw", "--db", dbPath, "--profile-id", profileId], {
        stdout: () => {},
        stderr: () => {},
      }),
      0,
    );
    assert.equal(
      (await sendMtls(restarted.address.port, `/v1/tasks/${profileId.slice(4)}/verify`, { imageDigest, nonce: crypto.randomUUID() })).status,
      403,
    );
    assert.equal(
      (await sendMtls(restarted.address.port, `/v1/tasks/${freshDigest.slice(7)}/approval`, { nonce: crypto.randomUUID() })).status,
      403,
    );
  } finally {
    await restarted.close();
  }

  const delegatedHost = await startRunnerTaskHost({
    origin, listenHost:"127.0.0.1", listenPort:0,
    dbPath:join(dir,"delegated.sqlite"), profileId,imageDigest,capacity:1,
    certPath:serverCert.certPath,keyPath:serverCert.keyPath,caPath,
    clientCertificateSha256:clientPin,enroll:true,
    delegatedApproval:{ ownerAccountId:"acct-1",workspaceId:"ws-1",
      connectionId:"conn-1",connectionRevision:"sha256:"+"1".repeat(64),
      executorId:"docker-local" },
  });
  try {
    const exact = { ...invocation,runId:"plan-delegated",planRunId:"plan-delegated" };
    const hash = await stableJsonDigest(exact);
    const approval = { executionApproved:true,spendingApproved:true,
      approvalId:"delegated-once",expiresAt:Date.now()+60_000 };
    const nonce = crypto.randomUUID();
    const path = `/v1/tasks/${hash.slice(7)}/approve`;
    assert.equal((await sendMtls(delegatedHost.address.port,path,{nonce,invocation:exact,approval},rogueCert)).status,403);
    assert.equal((await sendMtls(delegatedHost.address.port,path,{nonce,invocation:exact,approval})).status,201);
    assert.equal((await sendMtls(delegatedHost.address.port,`/v1/tasks/${hash.slice(7)}/approval`,{nonce})).status,200);
  } finally { await delegatedHost.close(); }

  const serveArgs = (db: string) => [
    "serve",
    "--origin", origin,
    "--listen-host", "127.0.0.1",
    "--port", "0",
    "--db", db,
    "--profile-id", profileId,
    "--image-digest", imageDigest,
    "--cert", serverCert.certPath,
    "--key", serverCert.keyPath,
    "--ca", caPath,
    "--client-cert-sha256", clientPin,
    "--enroll",
  ];

  // The first readable readiness message must already be safe to act on.
  // This runs in the isolated Node child, never in the test runner.
  const listeners = () => [process.listeners("SIGTERM"), process.listeners("SIGINT")];
  const initial = listeners();
  const events: string[] = [];
  const result = await runRunnerTaskHostCli(serveArgs(join(dir, "immediate.sqlite")), {
    stdout(line) {
      const { event, signal } = JSON.parse(line);
      events.push(event);
      if (event === "runner_task_host.listening") {
        assert.ok(process.emit("SIGINT", "SIGINT"));
        assert.ok(process.emit("SIGTERM", "SIGTERM"));
      }
      if (event === "runner_task_host.stopping" || event === "runner_task_host.stopped") {
        assert.equal(signal, "SIGINT");
      }
    },
    stderr: () => {},
  });
  assert.equal(result, 0);
  assert.deepEqual(events, [
    "runner_task_host.reconciled", "runner_task_host.listening",
    "runner_task_host.stopping", "runner_task_host.stopped",
  ]);
  assert.deepEqual(listeners(), initial);
  await assert.rejects(runRunnerTaskHostCli(serveArgs(join(dir, "failed.sqlite")), {
    stdout() { throw new Error("startup logging failed"); },
    stderr: () => {},
  }), /startup logging failed/);
  assert.deepEqual(listeners(), initial);

  // Also exercise a real SIGTERM from the supervisor.
  const cliBundle = process.env.RUNNER_HOST_CLI_BUNDLE;
  assert.ok(cliBundle);
  const child = spawn(
    process.execPath,
    [cliBundle, ...serveArgs(join(dir, "subprocess.sqlite"))],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  let stopped = false;
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("runner host CLI did not listen in time: " + stderr)), 10_000);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes('"runner_task_host.listening"')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`runner host CLI exited early (${code}): ${stderr}`));
      });
    });

    child.kill("SIGTERM");
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error("runner host CLI did not exit on SIGTERM")), 10_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        stopped = true;
        resolveExit(code);
      });
    });
    assert.equal(exitCode, 0, stderr);
    assert.ok(stdout.includes('"runner_task_host.reconciled"'));
    assert.ok(stdout.includes('"runner_task_host.listening"'));
    assert.ok(stdout.includes('"runner_task_host.stopped"'));
  } finally {
    if (!stopped && child.exitCode === null) child.kill("SIGKILL");
  }
}
