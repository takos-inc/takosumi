import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { SqlClient } from "../../../core/adapters/storage/sql.ts";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import { RUN_HEARTBEAT_STALE_MS, type OpenTofuRunner, type RunExecutionControl } from "../../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { ConnectionRunnerRegistration } from "./connection-runners.ts";
import { dockerMutationTransport } from "./docker-mutation-receipt.ts";

type DockerCommand = (args: string[]) => Promise<string>;
const execute = promisify(execFile);
export const localDockerCommand: DockerCommand = async (args) => {
  try {
    const result = await execute("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
      timeout: 30_000, maxBuffer: 16_384, env: { PATH: process.env.PATH },
    });
    return result.stdout.trim();
  } catch {
    throw new Error("Local Docker Runner command failed");
  }
};

type Attempt = {
  docker_attempt: string;
  docker_image: string;
  invocation_digest: string;
  docker_state: "starting" | "dispatched" | "retiring" | "removed";
};
const label = "takosumi.runner.invocation";
const idPattern = /^[a-f0-9]{64}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
function name(row: Attempt) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.docker_attempt) ||
      !digestPattern.test(row.docker_image) || !digestPattern.test(row.invocation_digest)) {
    throw new Error("Invalid Docker Runner record");
  }
  return "takosumi-run-" + row.docker_attempt;
}

async function inspect(command: DockerCommand, row: Attempt) {
  const expected = name(row);
  const observed = await command(["container", "inspect", "--format",
    `{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "${label}"}}|{{.State.Status}}`, expected]);
  const [id, actualName, image, digest, status, extra] = observed.split("|");
  if (!idPattern.test(id) || actualName !== "/" + expected || image !== row.docker_image ||
      digest !== row.invocation_digest || !status || extra !== undefined) {
    throw new Error("Docker Runner identity mismatch");
  }
  return { id, status };
}

// Recovery and dispatch compete for the same starting row. Never infer that a
// missing response means a dispatched Apply can be stopped or resubmitted.
export async function recoverDockerRunner(
  client: SqlClient, runId: string, command: DockerCommand = localDockerCommand,
): Promise<"removed" | "dispatched" | "unconfirmed"> {
  const { rows } = await client.query<Attempt>(
    `update takosumi_connection_runner_launches set docker_state =
       case when docker_state = 'starting' then 'retiring' else docker_state end
     where run_id = $1 and docker_attempt is not null
     returning docker_attempt, docker_image, invocation_digest, docker_state`, [runId],
  );
  const row = rows[0];
  if (!row) return "unconfirmed";
  if (row.docker_state === "dispatched" || row.docker_state === "removed") return row.docker_state;
  if (row.docker_state !== "retiring") throw new Error("Unknown Docker Runner state");
  const { id } = await inspect(command, row);
  if (await command(["container", "rm", "--force", id]) !== id) throw new Error("Unconfirmed Docker Runner removal");
  const result = await client.query(
    `update takosumi_connection_runner_launches set docker_state = 'removed'
     where run_id = $1 and docker_attempt = $2 and docker_state = 'retiring' returning run_id`,
    [runId, row.docker_attempt],
  );
  return result.rows.length === 1 ? "removed" : "unconfirmed";
}

/** A trusted, provider-free, offline Docker host. connect must only prepare
 * the transport, never submit a job or expose Docker access to the guest. */
export function dockerConnectionLauncher(
  client: SqlClient,
  connect: (id: string, invocation: ConnectionRunnerInvocation, control: RunExecutionControl) => Promise<OpenTofuRunner>,
  command: DockerCommand = localDockerCommand,
  onCleanupPending: (runId: string) => void = () => console.error("Docker Runner cleanup pending"),
): ConnectionRunnerRegistration["host"]["withIsolatedRunner"] {
  return async (input, control, dispatch, approval) => {
    const deadline = Math.min(approval.expiresAt, control.deadlineAt ?? Infinity);
    const lease = control.runLease;
    if (!lease?.leaseToken || lease.runId !== input.runId) throw new Error("Docker Runner lease unavailable");
    const check = () => {
      control.signal?.throwIfAborted();
      if (approval.executionApproved !== true || approval.spendingApproved !== true ||
          !Number.isFinite(deadline) || Date.now() >= deadline) {
        throw new Error("Docker Runner admission unavailable");
      }
    };
    check();
    const attempt = randomUUID();
    const { rows } = await client.query<Attempt>(
      `update takosumi_connection_runner_launches set docker_attempt=$2, docker_image=$3, docker_state='starting'
       where run_id=$1 and docker_attempt is null and invocation_digest=$4 and approval_digest=$5
         and exists (select 1 from takosumi_runs where id=$1 and status='running' and lease_token=$6
           and heartbeat_at + $7::bigint > extract(epoch from clock_timestamp()) * 1000 for update)
       returning docker_attempt, docker_image, invocation_digest, docker_state`,
      [input.runId, attempt, input.imageDigest, await stableJsonDigest(input), await stableJsonDigest(approval.approvalId),
        lease.leaseToken, RUN_HEARTBEAT_STALE_MS],
    );
    const row = rows[0];
    if (!row || row.docker_attempt !== attempt) throw new Error("Docker Runner already claimed or unavailable");
    let readyForCleanup = true;
    try {
      check();
      const id = await command(["container", "create", "--pull=never", "--name", name(row),
        "--label", label + "=" + row.invocation_digest, "--network", "none", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--read-only", "--user", "bun",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m", "--memory", "1g", "--cpus", "1",
        "--pids-limit", "128", "--env", "HOME=/tmp", row.docker_image]);
      if (!idPattern.test(id) || (await inspect(command, row)).id !== id) throw new Error("Unexpected Docker Runner ID");
      check();
      await command(["container", "start", id]);
      const running = await inspect(command, row);
      if (running.id !== id || running.status !== "running") throw new Error("Docker Runner did not start");
      const runner = await connect(id, input, control);
      check();
      const won = await client.query(
        `update takosumi_connection_runner_launches set docker_state='dispatched'
         where run_id=$1 and docker_attempt=$2 and docker_state='starting'
           and exists (select 1 from takosumi_runs where id=$1 and status='running' and lease_token=$3
             and heartbeat_at + $4::bigint > extract(epoch from clock_timestamp()) * 1000 for update)
         returning run_id`, [input.runId, attempt, lease.leaseToken, RUN_HEARTBEAT_STALE_MS],
      );
      if (won.rows.length !== 1) throw new Error("Docker Runner dispatch refused");
      check();
      readyForCleanup = false;
      const result = await dispatch(dockerMutationTransport(runner, input), {
        runId: input.runId, profileId: input.profileId, imageDigest: row.docker_image, isolation: "single-run",
      });
      // A cleanup failure cannot turn a confirmed Apply into a failed Apply.
      // The durable row remains recoverable even if the host loses this reply.
      try {
        const retired = await client.query(`update takosumi_connection_runner_launches set docker_state='retiring'
          where run_id=$1 and docker_attempt=$2 and docker_state='dispatched' returning run_id`, [input.runId, attempt]);
        readyForCleanup = retired.rows.length === 1;
      } catch { /* leave the last confirmed state intact */ }
      return result;
    } finally {
      const removed = readyForCleanup &&
        await recoverDockerRunner(client, input.runId, command).catch(() => "unconfirmed") === "removed";
      if (!removed) {
        try { onCleanupPending(input.runId); } catch { /* reporting must not erase the job outcome */ }
      }
    }
  };
}
