import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { isPrivateIP } from "../../../contract/reference/ip-classification.ts";
import { localDockerCommand } from "./docker-connection-runner.ts";
import type { DockerCommand } from "./docker-isolated-task.ts";

/** Finite operator-selected HTTPS destinations. Never derived from a module. */
export type RunnerEgress =
  | Readonly<{ hostname: string; hostnames?: never; gatewayImage: string }>
  | Readonly<{ hostnames: readonly string[]; hostname?: never; gatewayImage: string }>;
const id = /^[0-9a-f]{64}$/;
const label = "takosumi.runner.egress";
const host = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const blockedLabels = new Set(["internal","local","localhost","lan","home","arpa","onion","invalid","test","metadata","svc","cluster"]);
const maxHosts = 12;
const isolated = "com.docker.network.bridge.gateway_mode_ipv4";

export function initializeEgress(db: DatabaseSync) {
  db.exec(`create table if not exists runner_egress (
    invocation text primary key references runner_tasks(invocation), owner text not null unique,
    gateway_image text not null, inside text, outside text, gateway text
  )`);
}

function refuse(): never { throw Error("Runner egress unavailable"); }

/** Closed host set; a redirect or Provider declaration cannot add a destination. */
export function runnerEgressHostnames(policy: RunnerEgress): readonly string[] {
  if (!policy || !/^sha256:[a-f0-9]{64}$/.test(policy.gatewayImage)) refuse();
  const keys = Object.keys(policy).sort().join();
  if (keys !== "gatewayImage,hostname" && keys !== "gatewayImage,hostnames") refuse();
  const names = policy.hostname !== undefined ? [policy.hostname] : policy.hostnames;
  if (!Array.isArray(names) || names.length < 1 || names.length > maxHosts ||
      names.some(name => typeof name !== "string" || !host.test(name) ||
        name.split(".").some(label => blockedLabels.has(label))) ||
      new Set(names).size !== names.length) refuse();
  return Object.freeze([...names].sort());
}

export interface RunnerNetwork { readonly inside: string; readonly address: string; readonly hostname: string;
  readonly hostnames?: readonly string[] }
const networks = new WeakMap<RunnerNetwork,string>();
export function runnerNetworkArgs(network: RunnerNetwork | undefined, invocation: string) {
  if (network === undefined) return ["--network", "none"];
  if (networks.get(network) !== invocation) refuse();
  networks.delete(network);
  const names = network.hostnames ?? [network.hostname];
  return ["--network", network.inside, "--dns", "127.0.0.1",
    ...names.flatMap(name => ["--add-host", name+":"+network.address])];
}

export async function openRunnerEgress(
  db: DatabaseSync, invocation: string, policy: RunnerEgress, expiresAt: number,
  command: DockerCommand = localDockerCommand,
  resolve = async (hostname: string) => (await lookup(hostname, { all: true })).map(row => row.address),
) {
  const { gatewayImage } = policy;
  const hostnames = runnerEgressHostnames(policy);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 900_000 ||
      !/^sha256:[a-f0-9]{64}$/.test(invocation)) refuse();
  // Resolve every approved name before creating a Docker object or reserving
  // the task. The gateway uses only these pinned public IPv4 answers.
  const upstreams = await Promise.all(hostnames.map(async hostname => {
    const addresses = await resolve(hostname);
    const upstream = addresses.find(isIPv4);
    if (!upstream || addresses.some(address => isIP(address) === 0 || isPrivateIP(address))) refuse();
    return upstream;
  }));
  const owner = randomUUID();
  db.prepare("insert into runner_egress(invocation,owner,gateway_image) values(?,?,?)")
    .run(invocation, owner, gatewayImage);
  const mark = label + "=" + owner;
  async function create(role: "inside" | "outside" | "gateway", args: string[]) {
    const result = await command(args);
    if (!id.test(result) ||
        !db.prepare(`update runner_egress set ${role}=? where invocation=? and owner=? and ${role} is null returning owner`)
          .get(result, invocation, owner)) refuse();
    return result;
  }
  const inside = await create("inside", ["network","create","--driver","bridge","--internal",
    "--opt",isolated+"=isolated","--label",mark,"tks-in-"+owner]);
  const outside = await create("outside", ["network","create","--driver","bridge",
    "--opt","com.docker.network.bridge.enable_icc=false","--label",mark,"tks-out-"+owner]);
  // TLS stays end-to-end. HAProxy only inspects SNI and routes to DNS answers
  // pinned before allocation. No dynamic resolver, HTTP proxy or certificate.
  const header = `global
  maxconn 32
  nbthread 1
defaults
  mode tcp
  timeout connect 10s
  timeout client 120s
  timeout server 120s`;
  const config = hostnames.length === 1 ? `${header}
listen approved
  bind 0.0.0.0:443
  tcp-request inspect-delay 5s
  tcp-request content accept if { req.ssl_hello_type 1 } { req.ssl_sni -i ${hostnames[0]} }
  tcp-request content reject
  server endpoint ${upstreams[0]}:443` : `${header}
frontend approved
  bind 0.0.0.0:443
  tcp-request inspect-delay 5s
  tcp-request content accept if { req.ssl_hello_type 1 } { req.ssl_sni -i ${hostnames.join(" ")} }
  tcp-request content reject
${hostnames.map((name,index) => `  use_backend approved_${index} if { req.ssl_sni -i ${name} }`).join("\n")}
${hostnames.map((_name,index) => `backend approved_${index}
  mode tcp
  server endpoint ${upstreams[index]}:443`).join("\n")}`;
  // Bound the network lifetime independently of the host process. A lost
  // result may retain the offline guest until its State is reconciled.
  const gateway = await create("gateway", ["container","create","--pull=never","--name","tks-gw-"+owner,
    "--label",mark,"--network",outside,"--cap-drop","ALL","--security-opt","no-new-privileges",
    "--read-only","--user","haproxy","--memory","64m","--cpus","0.5","--pids-limit","16",
    "--sysctl","net.ipv4.ip_unprivileged_port_start=443","--entrypoint","/bin/sh",gatewayImage,
    "-ec",'remaining=$(( $1 - $(date +%s) )); test "$remaining" -gt 0; printf "%s\\n" "$2" | timeout -s KILL "$remaining" haproxy -db -f /dev/stdin',
    "gateway",String(Math.floor(expiresAt / 1000)),config]);
  await command(["network","connect",inside,gateway]);
  await command(["container","start",gateway]);
  const actual = JSON.parse(await command(["network","inspect","--format","{{json .}}",inside]));
  const address = actual.Containers?.[gateway]?.IPv4Address?.split("/")[0];
  if (actual.Id !== inside || actual.Driver !== "bridge" || actual.Internal !== true ||
      actual.Options?.[isolated] !== "isolated" || actual.Labels?.[label] !== owner ||
      Object.keys(actual.Containers).length !== 1 || !isIPv4(address) || !isPrivateIP(address)) refuse();
  const state = await command(["container","inspect","--format",
    '{{.Image}}|{{.State.Status}}|{{index .Config.Labels "takosumi.runner.egress"}}',gateway]);
  if (state !== gatewayImage+"|running|"+owner) refuse();
  const network = Object.freeze({ inside, address, hostname: hostnames[0]!, hostnames });
  networks.set(network, invocation);
  return network;
}

/** Call only after retirement of the Run container. An unknown Docker result
 * keeps the slot occupied for the next exclusive reconciliation. */
export async function closeRunnerEgress(
  db: DatabaseSync, invocation: string, command: DockerCommand = localDockerCommand,
): Promise<boolean> {
  const row = db.prepare("select * from runner_egress where invocation=?").get(invocation);
  if (!row) return true;
  const owner = row.owner;
  if (typeof owner !== "string" || !/^[a-f0-9-]{36}$/.test(owner)) return false;
  for (const role of ["gateway","inside","outside"] as const) {
    const kind = role === "gateway" ? "container" : "network";
    const name = ({gateway:"tks-gw-",inside:"tks-in-",outside:"tks-out-"})[role]+owner;
    const pinned = row[role];
    if (pinned !== null && (typeof pinned !== "string" || !id.test(pinned))) return false;
    const matches = await command([kind,"ls",...(kind==="container"?["--all"]:[]),"--quiet","--no-trunc",
      "--filter","label="+label+"="+owner,"--filter","name="+name]);
    if (!matches) {
      if (pinned && await command([kind,"ls",...(kind==="container"?["--all"]:[]),"--quiet","--no-trunc",
        "--filter","id="+pinned])) return false;
      continue;
    }
    if (!id.test(matches) || pinned && matches !== pinned) return false;
    const container = kind === "container";
    const format = container
      ? '{{.Name}}|{{index .Config.Labels "takosumi.runner.egress"}}|{{.Image}}'
      : '{{.Name}}|{{index .Labels "takosumi.runner.egress"}}|{{len .Containers}}';
    const result = await command([kind,"inspect","--format",format,matches]);
    if (result !== (container?"/":"")+name+"|"+owner+"|"+(container?row.gateway_image:"0")) return false;
    await command([kind,"rm",...(container?["--force"]:[]),matches]);
    if (await command([kind,"ls",...(container?["--all"]:[]),"--quiet","--no-trunc","--filter","id="+matches])) return false;
  }
  return true;
}
