import { runnerNetworkArgs, type RunnerNetwork } from "./docker-runner-egress.ts";
import { localDockerCommand } from "./docker-connection-runner.ts";
import { dockerRunnerTransport } from "./docker-runner-transport.ts";

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const label = "takosumi.runner.invocation";

export type DockerCommand = (args: string[]) => Promise<string>;
const idPattern = /^[a-f0-9]{64}$/;

function taskDocker(imageDigest: string, invocationDigest: string, command: DockerCommand) {
  if (typeof imageDigest !== "string" || !digestPattern.test(imageDigest) ||
      typeof invocationDigest !== "string" || !digestPattern.test(invocationDigest)) {
    throw new Error("Invalid Docker task digest");
  }
  const name = "takosumi-task-" + invocationDigest.slice(7);
  async function run(args: string[]) {
    try {
      return await command(["container", ...args]);
    } catch {
      throw new Error("Docker task command failed");
    }
  }
  async function inspect(id: string) {
    const observed = await run(["inspect", "--format",
      `{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "${label}"}}|{{.State.Status}}`, id]);
    const [actualId, actualName, image, invocation, status, extra] = observed.split("|");
    if (actualId !== id || actualName !== "/" + name || image !== imageDigest ||
        invocation !== invocationDigest || !status || extra !== undefined) {
      throw new Error("Docker task identity mismatch");
    }
    return status;
  }

  async function retire(id: string) {
    await inspect(id);
    if (await run(["rm", "--force", id]) !== id) throw new Error("Docker task removal unconfirmed");
  }

  return { name, run, inspect, retire };
}

// The caller must exclude concurrent launches and dispatch during recovery.
// A deterministic name alone cannot prove ownership after a lost create reply.
export async function reconcileDockerRetirement(
  imageDigest: string,
  invocationDigest: string,
  containerId: string | null,
  command: DockerCommand = localDockerCommand,
): Promise<"absent" | "removed" | "unknown"> {
  try {
    const { name, run, retire } = taskDocker(imageDigest, invocationDigest, command);
    if (containerId !== null && (typeof containerId !== "string" || !idPattern.test(containerId))) {
      return "unknown";
    }
    const list = (filter: string) => run(["ls", "--all", "--quiet", "--no-trunc", "--filter", filter]);
    const observed = await list("name=^/" + name + "$");
    if (observed === "") {
      return containerId === null || await list("id=" + containerId) === "" ? "absent" : "unknown";
    }
    if (containerId === null || observed !== containerId) return "unknown";
    await retire(containerId);
    return "removed";
  } catch {
    return "unknown";
  }
}

// The caller owns admission and decides when a dispatched task can be retired.
// A name collision never grants ownership, even for the same invocation.
export async function createDockerIsolatedTask(
  imageDigest: string,
  invocationDigest: string,
  command: DockerCommand = localDockerCommand,
  onCreated?: (id: string) => void,
  network?: RunnerNetwork,
) {
  const { name, run, inspect, retire: remove } = taskDocker(imageDigest, invocationDigest, command);
  const networkArgs = runnerNetworkArgs(network, invocationDigest);
  // Only an owner-issued egress task can install from a registry. OpenTofu
  // links its checked packages from this per-container cache. Keep the
  // checkout, temporary files and ordinary offline jobs non-executable.
  const providerArgs = network ? [
    "--tmpfs", "/run/takosumi-provider-cache:rw,exec,nosuid,nodev,size=512m,mode=0700,uid=1000,gid=1000",
    "--env", "TAKOSUMI_OPENTOFU_PLUGIN_CACHE_DIR=/run/takosumi-provider-cache",
  ] : [];
  const id = await run(["create", "--pull=never", "--name", name,
    "--label", label + "=" + invocationDigest, ...networkArgs, "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--read-only", "--user", "bun",
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=512m", ...providerArgs, "--memory", "1g", "--cpus", "1",
    "--pids-limit", "128", "--env", "HOME=/tmp", imageDigest]);
  if (typeof id !== "string" || !idPattern.test(id)) throw new Error("Invalid Docker task ID");

  const retire = () => remove(id);
  try {
    if (await inspect(id) !== "created") throw new Error("Unexpected Docker task state");
    try {
      onCreated?.(id);
    } catch {
      throw new Error("Docker task ID recording failed");
    }
    await run(["start", id]);
    if (await inspect(id) !== "running") throw new Error("Docker task did not start");
    return { imageDigest, containerId: id, ...dockerRunnerTransport(id), retire };
  } catch (error) {
    // Only a validated create result can reach here. Recheck ownership even
    // when start failed, since the daemon may have accepted the command.
    try {
      await retire();
    } catch {
      throw new Error("Docker task launch failed and cleanup is unconfirmed");
    }
    throw error;
  }
}
