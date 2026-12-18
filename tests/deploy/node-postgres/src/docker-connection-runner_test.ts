import { expect, test } from "bun:test";
import { dockerLaunchFixture } from "./docker-launch-fixture.ts";
import { dockerConnectionLauncher, recoverDockerRunner } from "../../../../deploy/node-postgres/src/docker-connection-runner.ts";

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
