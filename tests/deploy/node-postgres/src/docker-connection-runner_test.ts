import { dockerRequestRecorder, readDockerRequest } from "../../../../deploy/node-postgres/src/docker-request-record.ts";
import { startRunnerRequest } from "../../../../deploy/node-postgres/src/runner-request-clock.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { expect, test } from "bun:test";
import { dockerLaunchFixture } from "./docker-launch-fixture.ts";
import type { SqlParameters } from "../../../../core/adapters/storage/sql.ts";
import { dockerConnectionLauncher, recoverDockerRunner, type DockerRunnerTiming } from "../../../../deploy/node-postgres/src/docker-connection-runner.ts";

const image = "sha256:" + "1".repeat(64);
const id = "a".repeat(64);
async function fixture() {
  const f = await dockerLaunchFixture(image);
  const events: string[] = [];
  const pending: string[] = [];
  const state = { name: "", digest: f.digest, status: "created", failRemoval: false };
  const command = async (args: string[]) => {
    events.push(args[1]);
    switch (args[1]) {
      case "create":
        state.name = args[args.indexOf("--name") + 1];
        expect(args).toContain("--pull=never");
        expect(args).toContain("--read-only");
        expect(args[args.indexOf("--network") + 1]).toBe("none");
        expect(args.join(" ")).not.toContain(f.control.runLease.leaseToken);
        expect(args.join(" ")).not.toContain(f.approval.approvalId);
        return id;
      case "inspect": return [id, "/" + state.name, image, state.digest, state.status].join("|");
      case "start": state.status = "running"; return id;
      case "rm":
        expect(args.at(-1)).toBe(id);
        if (state.failRemoval) throw new Error("Docker unavailable");
        return id;
      default: throw new Error("unexpected Docker operation");
    }
  };
  const launch = (prepare?: () => Promise<void>) => dockerConnectionLauncher(f.client, async () => {
    await prepare?.();
    return { plan: async () => { throw new Error(); }, apply: async () => { throw new Error(); } };
  }, command, (runId) => pending.push(runId));
  return { ...f, events, pending, state, command, launch };
}

test("Docker cleanup never removes a mismatched container or retries its launch", async () => {
  const f = await fixture();
  try {
    f.state.digest = "sha256:" + "9".repeat(64);
    const run = () => f.launch()(f.input, f.control, async () => "unexpected", f.approval);
    await expect(run()).rejects.toThrow("identity mismatch");
    expect(f.events).not.toContain("rm");
    expect(f.events).not.toContain("start");
    expect(f.pending).toEqual([f.runId]);
    await expect(run()).rejects.toThrow("already claimed");
    expect(f.events.filter((event) => event === "create")).toHaveLength(1);
  } finally { await f.client.close(); }
});

test("Docker recovery wins against an outstanding launch before the job is sent", async () => {
  const f = await fixture();
  try {
    const launch = f.launch(async () => {
      expect(await recoverDockerRunner(f.client, f.runId, f.command)).toBe("removed");
    });
    await expect(launch(f.input, f.control, async () => "unexpected", f.approval)).rejects.toThrow("dispatch refused");
    expect(f.events.filter((event) => event === "rm")).toHaveLength(1);
  } finally { await f.client.close(); }
});

test("Docker recovery leaves an ambiguous dispatch alone and prevents another attempt", async () => {
  const f = await fixture();
  try {
    const run = () => f.launch()(f.input, f.control, async () => { throw new Error("job response lost"); }, f.approval);
    await expect(run()).rejects.toThrow("job response lost");
    expect(await recoverDockerRunner(f.client, f.runId, f.command)).toBe("dispatched");
    expect(f.pending).toEqual([f.runId]);
    expect(f.events).not.toContain("rm");
    await expect(run()).rejects.toThrow("already claimed");
  } finally { await f.client.close(); }
});

test("Docker cleanup failure preserves a confirmed result and remains recoverable", async () => {
  const f = await fixture();
  try {
    f.state.failRemoval = true;
    expect(await f.launch()(f.input, f.control, async () => "confirmed", f.approval)).toBe("confirmed");
    expect(f.pending).toEqual([f.runId]);
    f.state.failRemoval = false;
    expect(await recoverDockerRunner(f.client, f.runId, f.command)).toBe("removed");
    expect(await recoverDockerRunner(f.client, f.runId, f.command)).toBe("removed");
    expect(f.events.filter((event) => event === "rm")).toHaveLength(2);
  } finally { await f.client.close(); }
});

test("a lease takeover during preparation prevents Docker job dispatch and retires the container", async () => {
  const f = await fixture();
  try {
    const launch = f.launch(async () => {
      await f.client.query("update takosumi_runs set lease_token='new' where id=$1", [f.runId]);
    });
    await expect(launch(f.input, f.control, async () => "unexpected", f.approval)).rejects.toThrow("dispatch refused");
    expect(f.events.filter((event) => event === "rm")).toHaveLength(1);
    expect(f.pending).toEqual([]);
  } finally { await f.client.close(); }
});

test("cancellation immediately after the SQL dispatch fence retires only the unsent attempt", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const query = f.client.query.bind(f.client);
  const observed: DockerRunnerTiming[] = [];
  let sends = 0;
  try {
    const launch = dockerConnectionLauncher({
      transaction: f.client.transaction.bind(f.client),
      query: async <Row extends Record<string, unknown>>(sql: string, params?: SqlParameters) => {
        const result = await query<Row>(sql, params);
        if (sql.includes("set docker_state='dispatched'")) abort.abort(new Error("revoked"));
        return result;
      },
    }, async () => ({
      plan: async () => { throw new Error(); }, apply: async () => { throw new Error(); },
    }), f.command, (id) => f.pending.push(id), (timing) => { observed.push(timing); });
    await expect(launch(f.input, { ...f.control, signal: abort.signal }, async () => { sends++; }, f.approval))
      .rejects.toThrow("revoked");
    expect(sends).toBe(0);
    expect(f.events.filter((event) => event === "rm")).toHaveLength(1);
    expect(f.pending).toEqual([]);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ outcome: "not-sent", removed: true, dispatchStartedAt: null, dispatchMs: 0, invocationDigest: f.digest });
    expect(await recoverDockerRunner(f.client, f.runId, f.command)).toBe("removed");
  } finally { await f.client.close(); }
});

for (const outcome of ["confirmed", "unknown"] as const) {
  test("host timing distinguishes " + outcome + " dispatch without trusting guest data", async () => {
    const f = await fixture();
    try {
      let observed: DockerRunnerTiming | undefined;
      const launch = dockerConnectionLauncher(f.client, async () => ({
        plan: async () => { throw new Error(); }, apply: async () => { throw new Error(); },
      }), f.command, (id) => f.pending.push(id), async (timing) => {
        observed = timing;
        throw new Error("observer failed");
      });
      const run = launch(f.input, f.control, async () => {
        await Bun.sleep(8);
        if (outcome === "unknown") throw new Error("lost");
        return { durationMs: -1 };
      }, f.approval);
      if (outcome === "unknown") await expect(run).rejects.toThrow("lost");
      else expect(await run).toEqual({ durationMs: -1 });
      expect(observed).toMatchObject({ outcome, removed: outcome === "confirmed", runId: f.runId, phase: "plan" });
      expect(Number.isSafeInteger(observed!.dispatchStartedAt)).toBe(true);
      expect(observed!.dispatchMs).toBeGreaterThan(0);
      expect(observed!.prepareMs).toBeGreaterThanOrEqual(0);
      expect(observed!.cleanupMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(observed)).not.toContain(f.control.runLease.leaseToken);
      expect(JSON.stringify(observed)).not.toContain(f.approval.approvalId);
      expect(f.pending).toEqual(outcome === "confirmed" ? [] : [f.runId]);
    } finally { await f.client.close(); }
  });
}

async function finishPlan(f: Awaited<ReturnType<typeof fixture>>) {
  const { runId, workspaceId, capsuleId, requestedBy, profileId, executorId } = f.input;
  await f.client.query("update takosumi_runs set status='succeeded', lease_token=null, run_json=$2 where id=$1",
    [runId, JSON.stringify({ id: runId, workspaceId, capsuleId, createdBy: requestedBy, status: "succeeded",
      runnerProfileId: profileId, runnerAssignment: { runnerProfileId: profileId, executorId,
        selfManaged: true, connectionBacked: true } })]);
}

test("a lost retirement acknowledgement retains the same request across restart without repeating dispatch", async () => {
  const f = await fixture();
  let sends = 0;
  try {
    const launch = dockerConnectionLauncher({
      transaction: f.client.transaction.bind(f.client),
      query: async <Row extends Record<string, unknown>>(sql: string, params?: SqlParameters) => {
        const result = await f.client.query<Row>(sql, params);
        if (sql.includes("docker_request=case")) throw new Error("lost retirement reply");
        return result;
      },
    }, async () => ({
      plan: async () => { throw new Error(); }, apply: async () => { throw new Error(); },
    }), f.command, (runId) => f.pending.push(runId));
    const run = () => launch(f.input, f.control, async () => {
      sends++;
      const end = startRunnerRequest(f.runId, "plan");
      await Bun.sleep(5);
      end("response");
      end("unknown");
      return "success";
    }, f.approval);
    expect(await run()).toBe("success");
    expect(f.pending).toEqual([f.runId]);
    await expect(run()).rejects.toThrow("already claimed");
    expect(sends).toBe(1);
    expect(await readDockerRequest(f.client, f.input)).toBeNull();
    await finishPlan(f);
    expect(await readDockerRequest(f.client, f.input)).toBeNull();
    const restored = await PGliteSqlClient.fromDataDirSnapshot(await f.client.snapshotDataDir());
    try {
      expect(await recoverDockerRunner(restored, f.runId, f.command)).toBe("removed");
      const saved = await readDockerRequest(restored, f.input);
      expect(saved?.observation).toMatchObject({ action: "plan", runId: f.runId, outcome: "response" });
      expect(BigInt(saved!.observation.elapsedNs)).toBeGreaterThan(0n);
      expect(await readDockerRequest(restored, f.input)).toEqual(saved);
      expect(await readDockerRequest(restored, { ...f.input, workspaceId: "different" })).toBeNull();
      expect(await readDockerRequest(restored, { ...f.input, computeProvider: "operator" })).toBeNull();
      const rows = await restored.query("select docker_request from takosumi_connection_runner_launches");
      const serialized = JSON.stringify(rows.rows);
      expect(serialized).not.toContain(f.approval.approvalId);
      expect(serialized).not.toContain(f.control.runLease.leaseToken);
      await restored.query("update takosumi_runs set run_json=jsonb_set(run_json,'{runnerAssignment,selfManaged}','false')");
      expect(await readDockerRequest(restored, f.input)).toBeNull();
      await restored.query("update takosumi_runs set run_json=jsonb_set(run_json,'{runnerAssignment,selfManaged}','true')");
      expect(await readDockerRequest(restored, f.input)).toEqual(saved);
      await restored.query(`update takosumi_connection_runner_launches
        set docker_request=jsonb_set(docker_request,'{observation,elapsedNs}','"1"')`);
      expect(await readDockerRequest(restored, f.input)).toBeNull();
    } finally { await restored.close(); }
  } finally { await f.client.close(); }
});

test("absent, incomplete, overlapping and mismatched observations cannot become a measured result", async () => {
  for (const mode of ["missing", "unknown", "second", "wrong", "takeover"] as const) {
    const f = await fixture();
    try {
      await f.launch()(f.input, f.control, async () => {
        if (mode !== "missing") {
          const end = startRunnerRequest(mode === "wrong" ? "other" : f.runId, "plan");
          if (mode === "second") startRunnerRequest(f.runId, "plan");
          end(mode === "unknown" ? "unknown" : "response");
          if (mode === "takeover") await f.client.query("update takosumi_runs set lease_token='other'");
        }
        return "success";
      }, f.approval);
      await finishPlan(f);
      expect(await readDockerRequest(f.client, f.input)).toBeNull();
      expect(f.events.filter((event) => event === "rm")).toHaveLength(1);
    } finally { await f.client.close(); }
  }
});

test("Docker request recorder refuses source and compatibility checks without scoped claims", async () => {
  const f = await fixture();
  try {
    const source = { ...f.input, phase: "source_sync" as const, sourceId: "src_1",
      planRunId: f.runId, capsuleId: "cap_reserved_1" };
    expect(() => dockerRequestRecorder(source)).toThrow("not admitted");
    expect(await readDockerRequest(f.client, source)).toBeNull();
    const compatibility = { ...source, phase: "compatibility_check" as const };
    expect(() => dockerRequestRecorder(compatibility)).toThrow("not admitted");
    expect(await readDockerRequest(f.client, compatibility)).toBeNull();
    expect(f.events).toEqual([]);
  } finally { await f.client.close(); }
});
