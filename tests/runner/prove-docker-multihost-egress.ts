/** Explicit opt-in, read-only network proof for a customer-owned Docker Host.
 * Set TMPDIR on /root/dev, both pinned local image digests and a finite CSV of
 * public HTTPS hosts. No credentials, Provider mutations or image pulls. */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createDockerIsolatedTask } from "../../deploy/node-postgres/src/docker-isolated-task.ts";
import { closeRunnerEgress, initializeEgress, openRunnerEgress, runnerEgressHostnames } from "../../deploy/node-postgres/src/docker-runner-egress.ts";
import { localDockerCommand } from "../../deploy/node-postgres/src/docker-connection-runner.ts";

const sha = /^sha256:[a-f0-9]{64}$/u;
async function dockerExec(id: string, hosts: readonly string[], gateway: string): Promise<unknown> {
  const source = `import {connect} from "node:tls";
const hosts=JSON.parse(process.argv[1]);
const status=[];
for(const name of hosts){
  const r=await fetch("https://"+name+"/",{method:"HEAD",redirect:"manual",signal:AbortSignal.timeout(8000)});
  status.push({host:name,status:r.status});
  await r.body?.cancel();
}
const rejected=await new Promise(resolve=>{
  const socket=connect({host:process.argv[2],port:443,servername:"unapproved.example.org",rejectUnauthorized:false,timeout:5000});
  let done=false;
  const finish=value=>{if(!done){done=true;socket.destroy();resolve(value)}};
  socket.once("secureConnect",()=>finish(false));
  socket.once("error",()=>finish(true));
  socket.once("close",()=>finish(true));
  socket.once("timeout",()=>finish(true));
});
console.log(JSON.stringify({status,unapprovedSniRejected:rejected}));`;
  const result = await localDockerCommand(["container","exec",id,"bun","-e",source,JSON.stringify(hosts),gateway]);
  return JSON.parse(result);
}

export async function proveDockerMultihostEgress(): Promise<void> {
  const root = process.env.TMPDIR;
  const runnerImage = process.env.TAKOSUMI_EGRESS_PROOF_RUNNER_IMAGE;
  const gatewayImage = process.env.TAKOSUMI_EGRESS_PROOF_GATEWAY_IMAGE;
  const rawHosts = process.env.TAKOSUMI_EGRESS_PROOF_HOSTS;
  if (!root?.startsWith("/root/dev/tmp") || !sha.test(runnerImage ?? "") ||
      !sha.test(gatewayImage ?? "") || !rawHosts) throw new Error("Explicit local egress proof inputs required");
  const hosts = runnerEgressHostnames({hostnames:rawHosts.split(","),gatewayImage:gatewayImage!});
  const scratch = mkdtempSync(join(root,"docker-egress-proof-"));
  const database = new DatabaseSync(join(scratch,"proof.sqlite"));
  const invocation = "sha256:"+createHash("sha256").update(crypto.randomUUID()).digest("hex");
  database.exec("pragma journal_mode=WAL; create table runner_tasks(invocation text primary key)");
  database.prepare("insert into runner_tasks(invocation) values(?)").run(invocation);
  initializeEgress(database);
  let task: Awaited<ReturnType<typeof createDockerIsolatedTask>> | undefined;
  let clean = false;
  try {
    const network = await openRunnerEgress(database,invocation,
      {hostnames:hosts,gatewayImage:gatewayImage!},Date.now()+120_000+hosts.length*10_000);
    task = await createDockerIsolatedTask(runnerImage!,invocation,localDockerCommand,undefined,network);
    const observed = await dockerExec(task.containerId,hosts,network.address);
    if (!observed || typeof observed !== "object" ||
        (observed as {unapprovedSniRejected?:unknown}).unapprovedSniRejected !== true) {
      throw new Error("Unapproved SNI was not rejected");
    }
    await task.retire(); task = undefined;
    clean = await closeRunnerEgress(database,invocation);
    if (!clean) throw new Error("Egress cleanup unconfirmed");
    console.log(JSON.stringify({kind:"takosumi.docker-egress-proof@v1",hosts,
      imageDigest:runnerImage,gatewayDigest:gatewayImage,observed,cleanupConfirmed:true}));
  } finally {
    if (task) {
      const retired = await task.retire().then(() => true,() => false);
      if (retired) task = undefined;
    }
    if (!task && !clean) clean = await closeRunnerEgress(database,invocation).catch(() => false);
    database.close();
    if (clean) rmSync(scratch,{recursive:true,force:true});
    else console.error("Docker egress proof retains exact cleanup record at",scratch);
  }
}

if (import.meta.main) await proveDockerMultihostEgress();
