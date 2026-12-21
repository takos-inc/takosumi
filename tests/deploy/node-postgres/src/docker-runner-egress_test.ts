import { test, expect } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { closeRunnerEgress, initializeEgress, openRunnerEgress, runnerNetworkArgs } from "../../../../deploy/node-postgres/src/docker-runner-egress.ts";

const invocation = "sha256:" + "1".repeat(64);
const gatewayImage = "sha256:" + "2".repeat(64);
const policy = { hostname: "api.example.org", gatewayImage };
const inside = "3".repeat(64), outside = "4".repeat(64), gateway = "5".repeat(64);
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec("create table runner_tasks(invocation text primary key)");
  db.prepare("insert into runner_tasks values(?)").run(invocation);
  initializeEgress(db);
  return db;
}

test("reject malformed hosts and any nonpublic answer before Docker or task network allocation", async () => {
  const db = fixture();
  try {
    let calls = 0;
    for (const hostname of ["localhost", "api.example.org:443", "a.example\nserver wrong", "*.example.org", "127.0.0.1"]) {
      await expect(openRunnerEgress(db, invocation, { ...policy, hostname }, Date.now()+60_000, async () => { calls++; return ""; },
        async () => ["1.1.1.1"])).rejects.toThrow("unavailable");
    }
    for (const address of ["127.0.0.1", "10.0.0.8", "169.254.169.254", "::1", "::ffff:192.168.1.1"]) {
      await expect(openRunnerEgress(db, invocation, policy, Date.now()+60_000, async () => { calls++; return ""; },
        async () => ["1.1.1.1", address])).rejects.toThrow("unavailable");
    }
    expect(calls).toBe(0);
    expect(db.prepare("select * from runner_egress").all()).toEqual([]);
  } finally { db.close(); }
});

test("only the issued task uses the internal bridge and cleanup verifies every owned object", async () => {
  const db = fixture();
  try {
    const commands: string[][] = [];
    const run = async (args: string[]) => {
      commands.push(args);
      const owner = db.prepare("select owner from runner_egress").get()!.owner;
      if (args[1] === "create") return args[0] === "container" ? gateway : args.includes("--internal") ? inside : outside;
      if (args[1] === "inspect" && args[0] === "network") return JSON.stringify({
        Id: inside, Internal: true, Driver: "bridge", Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
        Labels: { "takosumi.runner.egress": owner }, Containers: { [gateway]: { IPv4Address: "172.25.0.2/16" } },
      });
      if (args[1] === "inspect") return gatewayImage+"|running|"+owner;
      return "";
    };
    const network = await openRunnerEgress(db, invocation, policy, Date.now()+60_000, run, async () => ["1.1.1.1"]);
    expect(runnerNetworkArgs(undefined, invocation)).toEqual(["--network","none"]);
    expect(() => runnerNetworkArgs({ ...network }, invocation)).toThrow();
    expect(() => runnerNetworkArgs(network, "another")).toThrow();
    expect(runnerNetworkArgs(network, invocation)).toEqual(["--network",inside,"--dns","127.0.0.1","--add-host","api.example.org:172.25.0.2"]);
    expect(() => runnerNetworkArgs(network, invocation)).toThrow();
    const config = commands.find(args => args[0] === "container" && args[1] === "create")!.at(-1)!;
    expect(config).toContain("req.ssl_sni -i api.example.org");
    expect(config).toContain("tcp-request content reject");
    expect(config).toContain("server endpoint 1.1.1.1:443");
    const removals: string[] = [];
    const bad = async (args: string[]) => {
      if (args[1] === "rm") removals.push(args.at(-1)!);
      return args[1] === "ls" ? gateway : "foreign";
    };
    expect(await closeRunnerEgress(db, invocation, bad)).toBe(false);
    expect(removals).toEqual([]);
  } finally { db.close(); }
});
