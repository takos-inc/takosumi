import { test, expect } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { createDockerIsolatedTask } from "../../../../deploy/node-postgres/src/docker-isolated-task.ts";
import { closeRunnerEgress, initializeEgress, openRunnerEgress, runnerEgressHostnames, runnerNetworkArgs } from "../../../../deploy/node-postgres/src/docker-runner-egress.ts";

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
    for (const hostname of ["localhost", "api.example.org:443", "a.example\nserver wrong", "*.example.org", "127.0.0.1",
      "metadata.aws.internal", "svc.cluster.local", "api.home.arpa"]) {
      await expect(openRunnerEgress(db, invocation, { ...policy, hostname }, Date.now()+60_000, async () => { calls++; return ""; },
        async () => ["1.1.1.1"])).rejects.toThrow("unavailable");
    }
    for (const address of ["127.0.0.1", "10.0.0.8", "169.254.169.254", "::1", "::ffff:192.168.1.1"]) {
      await expect(openRunnerEgress(db, invocation, policy, Date.now()+60_000, async () => { calls++; return ""; },
        async () => ["1.1.1.1", address])).rejects.toThrow("unavailable");
    }
    for (const names of [[], ["api.example.org","api.example.org"],
      Array.from({length:13},(_,i)=>`h${i}.example.org`),
      ["git.example.org","metadata.internal"], ["git.example.org","127.0.0.1"]]) {
      await expect(openRunnerEgress(db, invocation, { hostnames:names,gatewayImage }, Date.now()+60_000,
        async () => { calls++; return ""; }, async () => ["1.1.1.1"])).rejects.toThrow("unavailable");
    }
    for (const bad of [{ hostname:"api.example.org",hostnames:["git.example.org"],gatewayImage },
      { hostnames:["api.example.org"],gatewayImage,extra:"widen" }]) {
      await expect(openRunnerEgress(db, invocation, bad as never, Date.now()+60_000,
        async () => { calls++; return ""; }, async () => ["1.1.1.1"])).rejects.toThrow("unavailable");
    }
    await expect(openRunnerEgress(db, invocation,
      { hostnames:["git.example.org","registry.example.org"],gatewayImage }, Date.now()+60_000,
      async () => { calls++; return ""; }, async name =>
        name === "git.example.org" ? ["1.1.1.1"] : ["1.1.1.1","10.0.0.1"])).rejects.toThrow("unavailable");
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

test("finite Git, Registry and download hosts share one pinned SNI gateway", async () => {
  const db = fixture();
  try {
    const commands: string[][] = [];
    const run = async (args: string[]) => {
      commands.push(args);
      const owner = db.prepare("select owner from runner_egress").get()!.owner;
      if (args[1] === "create") return args[0] === "container" ? gateway : args.includes("--internal") ? inside : outside;
      if (args[1] === "inspect" && args[0] === "network") return JSON.stringify({
        Id:inside,Internal:true,Driver:"bridge",Options:{"com.docker.network.bridge.gateway_mode_ipv4":"isolated"},
        Labels:{"takosumi.runner.egress":owner},Containers:{[gateway]:{IPv4Address:"172.25.0.2/16"}},
      });
      if (args[1] === "inspect") return gatewayImage+"|running|"+owner;
      return "";
    };
    const policy = { hostnames:["releases.hashicorp.com","github.com","registry.opentofu.org"],gatewayImage };
    const pinned = runnerEgressHostnames(policy);
    policy.hostnames.push("metadata.internal");
    expect(pinned).toEqual(["github.com","registry.opentofu.org","releases.hashicorp.com"]);
    expect(Object.isFrozen(pinned)).toBe(true);
    policy.hostnames.pop();
    const observed: string[] = [];
    const network = await openRunnerEgress(db,invocation,policy,Date.now()+60_000,run,
      async name => { observed.push(name); return [name === "github.com" ? "1.1.1.1" :
        name === "registry.opentofu.org" ? "8.8.8.8" : "9.9.9.9"]; });
    expect(observed.sort()).toEqual([...policy.hostnames].sort());
    const image = "sha256:" + "6".repeat(64);
    const taskId = "7".repeat(64);
    const name = "takosumi-task-" + invocation.slice(7);
    const taskCalls: string[][] = [];
    let state = "created";
    const execute = async (args: string[]) => {
      taskCalls.push(args);
      if (args[1] === "inspect") return [taskId, "/" + name, image, invocation, state].join("|");
      if (args[1] === "start") state = "running";
      return taskId;
    };
    await expect(createDockerIsolatedTask(image, invocation, execute, undefined, { ...network }))
      .rejects.toThrow("Runner egress unavailable");
    expect(taskCalls).toHaveLength(0);
    const task = await createDockerIsolatedTask(image, invocation, execute, undefined, network);
    expect(taskCalls[0]).toEqual([
      "container", "create", "--pull=never", "--name", name,
      "--label", "takosumi.runner.invocation=" + invocation,
      "--network", inside, "--dns", "127.0.0.1",
      "--add-host", "github.com:172.25.0.2", "--add-host", "registry.opentofu.org:172.25.0.2",
      "--add-host", "releases.hashicorp.com:172.25.0.2",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--user", "bun",
      "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=512m",
      "--tmpfs", "/run/takosumi-provider-cache:rw,exec,nosuid,nodev,size=512m,mode=0700,uid=1000,gid=1000",
      "--env", "TAKOSUMI_OPENTOFU_PLUGIN_CACHE_DIR=/run/takosumi-provider-cache",
      "--memory", "1g", "--cpus", "1", "--pids-limit", "128", "--env", "HOME=/tmp", image,
    ]);
    await task.retire();
    expect(() => runnerNetworkArgs(network, invocation)).toThrow();
    expect(taskCalls.at(-1)).toEqual(["container", "rm", "--force", taskId]);
    const config = commands.find(args => args[0] === "container" && args[1] === "create")!.at(-1)!;
    for (const name of policy.hostnames) expect(config).toContain(`req.ssl_sni -i ${name}`);
    expect(config).toContain("tcp-request content reject");
    expect(config.match(/use_backend approved_/g)).toHaveLength(policy.hostnames.length);
    expect(config.match(/server endpoint /g)).toHaveLength(policy.hostnames.length);
    expect(config).not.toContain("default_backend");
    for (const address of ["1.1.1.1","8.8.8.8","9.9.9.9"]) expect(config).toContain(address+":443");
    expect(commands.filter(args => args[0] === "container" && args[1] === "create")).toHaveLength(1);
    const localGateway = process.env.TAKOSUMI_EGRESS_GATEWAY_PROOF_IMAGE;
    if (localGateway) {
      expect(localGateway).toMatch(/^sha256:[a-f0-9]{64}$/);
      const child = Bun.spawn(["docker","--host","unix:///var/run/docker.sock","run","-i","--rm","--pull=never",
        "--network","none","--entrypoint","haproxy",localGateway,"-c","-f","/dev/stdin"],
      { stdin:"pipe",stdout:"pipe",stderr:"pipe" });
      const timeout = setTimeout(() => child.kill("SIGKILL"),20_000);
      try {
        child.stdin.write(config+"\n");
        child.stdin.end();
        const [code,stderr,stdout] = await Promise.all([child.exited,new Response(child.stderr).text(),
          new Response(child.stdout).text()]);
        if (code !== 0) throw new Error(`HAProxy rejected the finite SNI policy: ${(stderr+stdout).slice(-500)}`);
      } finally { clearTimeout(timeout); }
    }
  } finally { db.close(); }
});
