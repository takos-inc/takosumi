import type { DatabaseSync } from "node:sqlite";
import { createDockerIsolatedTask, reconcileDockerRetirement, type DockerCommand } from "./docker-isolated-task.ts";
import { initializeEgress, openRunnerEgress, closeRunnerEgress, type RunnerEgress } from "./docker-runner-egress.ts";
import { createRunnerHttpsServer } from "./runner-https.ts";

const digest = /^sha256:[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
type Ticket = Readonly<{
  profileId: string;
  imageDigest: string;
  runId: string;
  planRunId: string;
  phase: "plan" | "apply" | "destroy";
  expiresAt: number;
  approvalDigest: string;
}>;
type Policy = {
  readonly database: DatabaseSync;
  readonly profileId: string;
  readonly imageDigest: string;
  readonly capacity: number;
  readonly egress?: RunnerEgress;
  /** Live enrollment for the pinned customer profile. Does not authorize a task. */
  readonly enrolled?: () => Promise<boolean>;
  /** Host policy for this exact operation and approved connection. */
  readonly permitted: (invocationDigest: string, ticket: Ticket) => Promise<boolean>;
};
type Task = {
  ticket: Ticket;
  container: Awaited<ReturnType<typeof createDockerIsolatedTask>>;
  busy: boolean;
  dispatched: boolean;
  answered: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
function empty(status: number) {
  return new Response(null, { status });
}

function valid(t: Ticket, policy: Policy) {
  return t && Object.keys(t).sort().join() === "approvalDigest,expiresAt,imageDigest,phase,planRunId,profileId,runId" &&
    t.profileId === policy.profileId && t.imageDigest === policy.imageDigest &&
    typeof t.approvalDigest === "string" && digest.test(t.approvalDigest) &&
    typeof t.runId === "string" && id.test(t.runId) && typeof t.planRunId === "string" && id.test(t.planRunId) &&
    ["plan", "apply", "destroy"].includes(t.phase) && (t.phase === "plan") === (t.runId === t.planRunId) &&
    Number.isSafeInteger(t.expiresAt) && t.expiresAt > Date.now() && t.expiresAt <= Date.now() + 900_000;
}

function route(ticket: Ticket, path: string, method: string) {
  if (method === "GET" && path === "/healthz") return "ready";
  const match = /^\/runs\/([^/]+)(\/.*)?$/.exec(path);
  if (!match || (match[1] !== ticket.runId && match[1] !== ticket.planRunId)) return;
  if (method === "POST" && !match[2]) return "submit";
  if (method === "GET" && /^\/artifacts\/(tfplan|tfplan-json|tf-lockfile|tfstate)$/.test(match[2] ?? "")) return "read";
  if (method === "PUT" && ["/source-archive/restore", "/artifacts/tfplan", "/artifacts/tfstate"].includes(match[2]!)) return "prepare";
  if (method === "POST" && match[2] === "/plan-state-metadata" && ticket.phase !== "plan") return "prepare";
  return undefined;
}

async function matchesJob(request: Request, path: string, ticket: Ticket) {
  const envelope = await request.clone().json() as {
    kind: string; action: string; runId: string;
    request: {
      planRun: { id: string; runnerProfileId: string; operation: string;
        runnerAssignment: { selfManaged: boolean; connectionBacked: boolean } };
      runnerProfile: { id: string; executionEvidenceAuthority: { executorArtifact: { digest: string } } };
      applyRun?: { id: string; planRunId: string; runnerProfileId: string; operation: string };
    };
  };
  const job = envelope?.request;
  const plan = job?.planRun;
  return envelope?.kind === "takosumi.opentofu-run@v1" && envelope.action === ticket.phase &&
    path === "/runs/" + envelope.runId && plan?.id === ticket.planRunId &&
    plan.runnerProfileId === ticket.profileId && job.runnerProfile?.id === ticket.profileId &&
    plan.runnerAssignment?.selfManaged === true && plan.runnerAssignment.connectionBacked === true &&
    job.runnerProfile.executionEvidenceAuthority?.executorArtifact?.digest === ticket.imageDigest &&
    (ticket.phase === "plan" ? job.applyRun === undefined :
      job.applyRun?.id === ticket.runId && job.applyRun.planRunId === ticket.planRunId &&
      job.applyRun.runnerProfileId === ticket.profileId && job.applyRun.operation === plan.operation && (plan.operation === "destroy") === (ticket.phase === "destroy"));
}

/** This handler is only for the dedicated, mutually authenticated listener.
 * SQLite retains small admission records, never job, credential or State bytes. */
export function runnerTaskHandler(input: Policy, create = createDockerIsolatedTask) {
  const policy = Object.freeze({ ...input, egress: input.egress && Object.freeze({ ...input.egress }) });
  if (!/^oci-[a-f0-9]{64}$/.test(policy.profileId) || !digest.test(policy.imageDigest) ||
      !Number.isSafeInteger(policy.capacity) || policy.capacity < 1) throw Error("Invalid Runner task policy");
  const permitted = async (key: string, ticket: Ticket) =>
    (!policy.enrolled || await policy.enrolled() === true) && await policy.permitted(key, ticket) === true;
  const db = policy.database;
  db.exec(`create table if not exists runner_tasks(
    invocation text primary key, approval text not null unique, run text not null unique,
    image text not null, phase text not null, expires integer not null, state text not null,
    container text
  ); create index if not exists runner_active_tasks on runner_tasks(state) where state!='removed'`);
  initializeEgress(db);
  const reserve = db.prepare(`insert into runner_tasks(invocation,approval,run,image,phase,expires,state)
    select ?,?,?,?,?,?,'starting' where (select count(*) from runner_tasks where state!='removed') < ?
    on conflict do nothing returning invocation`);
  const transition = db.prepare("update runner_tasks set state=? where invocation=? and state=? returning invocation");
  const active = new Map<string, Task>();
  async function retire(key: string, task: Task) {
    if (task.busy || task.dispatched && !task.answered) return empty(409);
    task.busy = true;
    clearTimeout(task.timer);
    const previous = task.answered ? "answered" : "ready";
    if (!transition.get("retiring", key, previous)) return empty(409);
    await task.container.retire();
    if (!await closeRunnerEgress(db, key)) throw Error("Runner egress cleanup pending");
    if (!transition.get("removed", key, "retiring")) throw Error("Task removal not recorded");
    active.delete(key);
    return empty(204);
  }

  return async (request: Request) => {
    const url = new URL(request.url);
    const match = /^\/v1\/tasks\/([a-f0-9]{64})\/(verify|open|retire|relay\/.*)$/.exec(url.pathname);
    if (!match || url.search || url.hash) return empty(404);
    const key = "sha256:" + match[1];
    const action = match[2]!;
    if (action === "verify") {
      if (request.method !== "POST" || request.headers.get("content-type") !== "application/json" ||
          !policy.enrolled || "oci-" + match[1] !== policy.profileId) return empty(403);
      const text = await request.text();
      if (text.length > 256) return empty(400);
      let value;
      try { value = JSON.parse(text); } catch { return empty(400); }
      if (value?.imageDigest !== policy.imageDigest || typeof value.nonce !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.nonce) ||
          await policy.enrolled() !== true || request.signal.aborted) return empty(403);
      return Response.json({ capability: "runner.oci.launch", profileId: policy.profileId,
        imageDigest: policy.imageDigest, nonce: value.nonce });
    }
    if (action === "open") {
      if (request.method !== "POST" || request.headers.get("content-type") !== "application/json") return empty(400);
      const text = await request.text();
      if (text.length > 2048) return empty(400);
      let ticket: Ticket;
      try { ticket = Object.freeze(JSON.parse(text)); } catch { return empty(400); }
      if (!valid(ticket, policy) || !await permitted(key, ticket) || !valid(ticket, policy) || request.signal.aborted)
        return empty(403);
      if (!reserve.get(key, ticket.approvalDigest, ticket.runId, ticket.imageDigest, ticket.phase, ticket.expiresAt, policy.capacity))
        return empty(409);
      let opening = false;
      let container: Task["container"] | undefined;
      try {
        const network = policy.egress ? await openRunnerEgress(db, key, policy.egress, ticket.expiresAt) : undefined;
        if (network && (!await permitted(key, ticket) || !valid(ticket, policy) || request.signal.aborted))
          return empty(403);
        opening = true;
        container = await create(policy.imageDigest, key, undefined, containerId => {
          if (!db.prepare("update runner_tasks set container=? where invocation=? and state='starting' and container is null returning invocation")
            .get(containerId, key)) throw Error("Unable to record Runner task");
        }, network);
        if (container.imageDigest !== policy.imageDigest || !transition.get("ready", key, "starting"))
          return empty(409);
      } finally {
        // No job has been sent. Retain the reservation until both the Runner
        // and all network resources are confirmed absent.
        const row = db.prepare("select container,state from runner_tasks where invocation=?").get(key);
        if (row?.state === "starting") {
          const absent = !opening || (container
            ? await container.retire().then(() => true, () => false)
            : create === createDockerIsolatedTask && await reconcileDockerRetirement(
              policy.imageDigest, key, typeof row.container === "string" ? row.container : null,
            ) !== "unknown");
          if (absent && await closeRunnerEgress(db, key).catch(() => false)) transition.get("removed", key, "starting");
        }
      }
      const task: Task = { ticket, container, busy: false, dispatched: false, answered: false };
      active.set(key, task);
      task.timer = setTimeout(() => {
        if (!task.dispatched && !task.busy) void retire(key, task).catch(() => console.warn("Runner cleanup pending"));
      }, Math.max(1, ticket.expiresAt - Date.now()));
      if (!valid(ticket, policy) || request.signal.aborted) {
        await retire(key, task);
        return empty(403);
      }
      return Response.json({ invocationDigest: key, runId: ticket.runId, imageDigest: container.imageDigest,
        profileId: ticket.profileId, isolation: "single-run" }, { status: 201 });
    }
    const task = active.get(key);
    if (!task || task.busy) return empty(409);
    if (action === "retire") return request.method === "POST" ? retire(key, task) : empty(405);
    const path = action.slice("relay".length);
    const op = route(task.ticket, path, request.method);
    if (!op || (op === "read" ? !task.answered : task.dispatched)) return empty(409);
    task.busy = true;
    try {
      if (op === "submit" && !await matchesJob(request, path, task.ticket).catch(() => false)) return empty(400);
      if (op !== "read" && (!valid(task.ticket, policy) || !await permitted(key, task.ticket) ||
          !valid(task.ticket, policy))) return empty(403);
      request.signal.throwIfAborted();
      if (op === "submit") {
        if (!transition.get("dispatched", key, "ready")) return empty(409);
        task.dispatched = true;
      }
      const response = await task.container.fetch(new Request("https://opentofu-runner.internal" + path, request));
      if (op === "submit") {
        if (!transition.get("answered", key, "dispatched")) return empty(409);
        task.answered = true;
      }
      return response;
    } finally {
      task.busy = false;
      if (!task.dispatched && Date.now() >= task.ticket.expiresAt) await retire(key, task);
    }
  };
}

export function createRunnerTaskServer(
  tls: Omit<Parameters<typeof createRunnerHttpsServer>[0], "handle">, policy: Policy,
) {
  return createRunnerHttpsServer({ ...tls, handle: runnerTaskHandler(policy) });
}

/** Exclusive startup/maintenance operation. Never reachable through HTTPS.
 * Require independent finality for any task that may have executed Apply or
 * Destroy. A Docker response alone is not durable State custody. */
export async function reconcileRunnerTasks(
  database: DatabaseSync,
  settled: (invocationDigest: string, runId: string, phase: "apply" | "destroy") => Promise<boolean>,
  command?: DockerCommand,
) {
  initializeEgress(database);
  const rows = database.prepare("select invocation,run,phase,state,image,container from runner_tasks where state!='removed'").all();
  let removed = 0;
  for (const row of rows) {
    const { invocation, run, phase, state, image, container } = row;
    if (typeof invocation !== "string" || typeof run !== "string" || typeof image !== "string" ||
        !(typeof container === "string" || container === null) || typeof state !== "string" ||
        !["starting", "ready", "dispatched", "answered", "retiring"].includes(state) ||
        (phase !== "plan" && phase !== "apply" && phase !== "destroy")) continue;
    if ((state === "dispatched" || state === "answered") && phase !== "plan" &&
        !await settled(invocation, run, phase)) continue;
    if (!database.prepare("update runner_tasks set state='retiring' where invocation=? and state=? and container is ? returning invocation")
      .get(invocation, state, container)) continue;
    const outcome = await reconcileDockerRetirement(image, invocation, container, command);
    if (outcome !== "unknown" && await closeRunnerEgress(database, invocation, command).catch(() => false) && database.prepare("update runner_tasks set state='removed' where invocation=? and state='retiring' returning invocation")
      .get(invocation)) removed++;
  }
  return { removed, pending: rows.length - removed };
}
