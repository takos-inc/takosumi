import { test, expect } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { runnerTaskHandler, reconcileRunnerTasks } from "../../../../deploy/node-postgres/src/runner-task-host.ts";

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
