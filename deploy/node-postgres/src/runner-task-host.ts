import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import type { LaunchApproval } from "../../../core/domains/deploy-control/connection_launch.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { DatabaseSync } from "node:sqlite";
import { createDockerIsolatedTask, reconcileDockerRetirement, type DockerCommand } from "./docker-isolated-task.ts";
import { initializeEgress, openRunnerEgress, closeRunnerEgress, type RunnerEgress } from "./docker-runner-egress.ts";
import { createRunnerHttpsServer } from "./runner-https.ts";
import {
  runnerTaskJobMatches, runnerTaskRoute, sourceTaskPhase, validRunnerTaskSourceInvocation,
  validRunnerTaskTicket,
  verifiedCompatibilityAttachment,
  type RunnerTaskTicket,
} from "../../shared/runner-task-protocol.ts";

const digest = /^sha256:[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const targetId = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
type Ticket = RunnerTaskTicket;
export type ApprovedTask = Readonly<{ invocation: ConnectionRunnerInvocation; approval: LaunchApproval }>;
export type DelegatedApprovalTarget = Pick<ConnectionRunnerInvocation,
  "connectionId" | "connectionRevision" | "ownerAccountId" | "workspaceId" | "executorId">;

type Policy = {
  readonly database: DatabaseSync;
  readonly profileId: string;
  readonly imageDigest: string;
  readonly capacity: number;
  readonly egress?: RunnerEgress;
  /** Live enrollment for the pinned customer profile. Does not authorize a task. */
  readonly enrolled?: () => Promise<boolean>;
} & (
  | { readonly permitted: (invocationDigest: string, ticket: Ticket) => Promise<boolean>; readonly lookupApproval?: never }
  | { readonly lookupApproval: (digest: string) => Promise<ApprovedTask | undefined>;
      readonly enrolled: () => Promise<boolean>; readonly permitted?: never;
      /** Host-owner opt-in to mTLS Control decisions for this one exact target. */
      readonly delegatedApproval?: {
        readonly target: DelegatedApprovalTarget;
        approve(input: ApprovedTask): Promise<unknown>;
      } }
);

// Only the task owner can supply an existing approval. Nothing sent over
// the private listener creates, renews or extends the owner's decision.
async function approvedTask(policy: Policy, key: string) {
  const record = await policy.lookupApproval?.(key);
  if (!record) return;
  const { invocation, approval } = structuredClone(record);
  const delegated = "delegatedApproval" in policy ? policy.delegatedApproval?.target : undefined;
  if (delegated && (invocation.connectionId !== delegated.connectionId ||
      invocation.connectionRevision !== delegated.connectionRevision ||
      invocation.ownerAccountId !== delegated.ownerAccountId ||
      invocation.requestedBy !== delegated.ownerAccountId ||
      invocation.workspaceId !== delegated.workspaceId ||
      invocation.executorId !== delegated.executorId)) return;
  if (invocation.computeProvider !== undefined || invocation.profileId !== policy.profileId ||
      invocation.imageDigest !== policy.imageDigest || approval.executionApproved !== true ||
      approval.spendingApproved !== true || typeof approval.approvalId !== "string" ||
      !id.test(approval.approvalId) || !Number.isSafeInteger(approval.expiresAt) ||
      (sourceTaskPhase(invocation.phase) && !validRunnerTaskSourceInvocation(invocation)) ||
      await stableJsonDigest(invocation) !== key || approval.expiresAt <= Date.now()) return;
  return { invocation, approval };
}
type Task = {
  ticket: Ticket;
  container: Awaited<ReturnType<typeof createDockerIsolatedTask>>;
  busy: boolean;
  dispatched: boolean;
  answered: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
function taskReply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
}

function empty(status: number) {
  return new Response(null, { status });
}

function valid(t: Ticket, policy: Policy) {
  return validRunnerTaskTicket(t, { profileId: policy.profileId, imageDigest: policy.imageDigest, now: Date.now() });
}

/** This handler is only for the dedicated, mutually authenticated listener.
 * SQLite retains small admission records, never job, credential or State bytes. */
export function runnerTaskHandler(input: Policy, create = createDockerIsolatedTask) {
  const egress = input.egress && (input.egress.hostnames !== undefined
    ? Object.freeze({ hostnames: Object.freeze([...input.egress.hostnames]), gatewayImage: input.egress.gatewayImage })
    : Object.freeze({ hostname: input.egress.hostname!, gatewayImage: input.egress.gatewayImage }));
  const policy = Object.freeze({ ...input, egress });
  if (!/^oci-[a-f0-9]{64}$/.test(policy.profileId) || !digest.test(policy.imageDigest) ||
      !Number.isSafeInteger(policy.capacity) || policy.capacity < 1) throw Error("Invalid Runner task policy");
  if (policy.lookupApproval !== undefined && (typeof policy.lookupApproval !== "function" ||
      typeof policy.enrolled !== "function" || policy.permitted !== undefined)) throw Error("Invalid Runner approval policy");
  const delegation = "delegatedApproval" in policy ? policy.delegatedApproval : undefined;
  if (delegation && (typeof policy.lookupApproval !== "function" ||
      typeof policy.enrolled !== "function" || typeof delegation.approve !== "function" ||
      !delegation.target ||
      ![delegation.target.connectionId,delegation.target.ownerAccountId,
        delegation.target.workspaceId].every(value =>
        typeof value === "string" && targetId.test(value)) ||
      !id.test(delegation.target.executorId) ||
      !digest.test(delegation.target.connectionRevision))) throw Error("Invalid delegated Runner approval policy");
  const permitted = async (key: string, ticket: Ticket) => {
    if (policy.enrolled && await policy.enrolled() !== true) return false;
    if (!policy.lookupApproval) return !sourceTaskPhase(ticket.phase) && await policy.permitted(key, ticket) === true;
    const record = await approvedTask(policy, key);
    return !!record && record.invocation.runId === ticket.runId && record.invocation.planRunId === ticket.planRunId &&
      record.invocation.phase === ticket.phase && record.approval.expiresAt >= ticket.expiresAt &&
      await stableJsonDigest(record.approval.approvalId) === ticket.approvalDigest;
  };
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
    if (task.busy || task.dispatched && !task.answered && !sourceTaskPhase(task.ticket.phase)) return empty(409);
    task.busy = true;
    clearTimeout(task.timer);
    const previous = task.answered ? "answered" : task.dispatched ? "dispatched" : "ready";
    if (!transition.get("retiring", key, previous)) return empty(409);
    await task.container.retire();
    if (!await closeRunnerEgress(db, key)) throw Error("Runner egress cleanup pending");
    if (!transition.get("removed", key, "retiring")) throw Error("Task removal not recorded");
    active.delete(key);
    return empty(204);
  }

  return async (request: Request) => {
    const url = new URL(request.url);
    const match = /^\/v1\/tasks\/([a-f0-9]{64})\/(verify|approval|approve|open|retire|relay\/.*)$/.exec(url.pathname);
    if (!match || url.search || url.hash) return empty(404);
    const key = "sha256:" + match[1];
    const action = match[2]!;
    if (action === "approve") {
      if (!delegation || request.method !== "POST" ||
          request.headers.get("content-type") !== "application/json") return empty(403);
      const body = await request.text();
      if (body.length > 8192) return empty(413);
      let value: { nonce?: unknown; invocation?: ConnectionRunnerInvocation; approval?: LaunchApproval };
      try { value = JSON.parse(body); } catch { return empty(400); }
      const nonce = value?.nonce;
      const invocation = value?.invocation;
      const approval = value?.approval;
      const target = delegation.target;
      if (!value || Object.keys(value).sort().join() !== "approval,invocation,nonce" ||
          typeof nonce !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(nonce) ||
          !invocation || invocation.computeProvider !== undefined ||
          invocation.profileId !== policy.profileId || invocation.imageDigest !== policy.imageDigest ||
          invocation.connectionId !== target.connectionId ||
          invocation.connectionRevision !== target.connectionRevision ||
          invocation.ownerAccountId !== target.ownerAccountId ||
          invocation.requestedBy !== target.ownerAccountId ||
          invocation.workspaceId !== target.workspaceId || invocation.executorId !== target.executorId ||
          await stableJsonDigest(invocation) !== key ||
          approval?.executionApproved !== true || approval.spendingApproved !== true ||
          typeof approval.approvalId !== "string" || !id.test(approval.approvalId) ||
          !Number.isSafeInteger(approval.expiresAt) || approval.expiresAt <= Date.now() ||
          approval.expiresAt > Date.now()+120_000 || request.signal.aborted ||
          await policy.enrolled?.() !== true) return empty(403);
      const existing = await approvedTask(policy, key);
      if (existing && (await stableJsonDigest(existing.invocation) !== key ||
          existing.approval.approvalId !== approval.approvalId ||
          existing.approval.expiresAt !== approval.expiresAt)) return empty(409);
      if (!existing) {
        try { await delegation.approve({ invocation, approval }); }
        catch { return empty(409); }
      }
      const saved = await approvedTask(policy, key);
      if (!saved || saved.approval.approvalId !== approval.approvalId ||
          saved.approval.expiresAt !== approval.expiresAt ||
          request.signal.aborted || await policy.enrolled?.() !== true) return empty(403);
      return taskReply({ nonce, invocationDigest: key,
        approvalId: approval.approvalId, expiresAt: approval.expiresAt }, existing ? 200 : 201);
    }
    if (action === "approval") {
      if (!policy.lookupApproval || request.method !== "POST" ||
          request.headers.get("content-type") !== "application/json") return empty(403);
      const body = await request.text();
      if (body.length > 128) return empty(400);
      let value;
      try { value = JSON.parse(body); } catch { return empty(400); }
      if (!value || Object.keys(value).join() !== "nonce" || typeof value.nonce !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.nonce) ||
          await policy.enrolled() !== true) return empty(403);
      const record = await approvedTask(policy, key);
      if (!record || request.signal.aborted) return empty(403);
      return taskReply({ nonce: value.nonce, invocationDigest: key, executionApproved: true, spendingApproved: true,
        approvalId: record.approval.approvalId, expiresAt: record.approval.expiresAt });
    }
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
      return taskReply({ capability: "runner.oci.launch", profileId: policy.profileId,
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
          // Creating the container can outlive the caller. Record the exact
          // identity for retirement first, then refuse to start a stale task.
          if (request.signal.aborted || !valid(ticket, policy)) throw Error("Runner opening cancelled");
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
      return taskReply({ invocationDigest: key, runId: ticket.runId, imageDigest: container.imageDigest,
        profileId: ticket.profileId, isolation: "single-run" }, 201);
    }
    const task = active.get(key);
    if (!task || task.busy) return empty(409);
    if (action === "retire") return request.method === "POST" ? retire(key, task) : empty(405);
    const path = action.slice("relay".length);
    const op = runnerTaskRoute(task.ticket, path, request.method);
    if (!op || (op === "read" ? !task.answered : task.dispatched)) return empty(409);
    task.busy = true;
    try {
      if (op === "submit") {
        const approved = sourceTaskPhase(task.ticket.phase)
          ? await approvedTask(policy, key) : undefined;
        const envelope = await request.clone().json().catch(() => undefined);
        if (!runnerTaskJobMatches(task.ticket, path, envelope, approved?.invocation)) return empty(400);
      }
      if (op !== "read" && (!valid(task.ticket, policy) || !await permitted(key, task.ticket) ||
          !valid(task.ticket, policy))) return empty(403);
      let archive: Uint8Array | undefined;
      if (op === "prepare" && task.ticket.phase === "compatibility_check") {
        const approved = await approvedTask(policy, key);
        if (!approved?.invocation.sourceArchiveDigest) return empty(403);
        archive = await verifiedCompatibilityAttachment(request, approved.invocation.sourceArchiveDigest);
        if (!archive) return empty(400);
        if (!valid(task.ticket, policy) || !await permitted(key, task.ticket)) return empty(403);
      }
      request.signal.throwIfAborted();
      if (op === "submit") {
        if (!transition.get("dispatched", key, "ready")) return empty(409);
        task.dispatched = true;
      }
      const forwarded = archive
        ? new Request("https://opentofu-runner.internal" + path, { method: "PUT", headers: request.headers,
          body: new Uint8Array(archive).buffer, signal: request.signal })
        : new Request("https://opentofu-runner.internal" + path, request);
      const response = await task.container.fetch(forwarded);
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
        (phase !== "plan" && phase !== "apply" && phase !== "destroy" &&
          phase !== "source_sync" && phase !== "compatibility_check")) continue;
    if ((state === "dispatched" || state === "answered") &&
        (phase === "apply" || phase === "destroy") &&
        !await settled(invocation, run, phase)) continue;
    if (!database.prepare("update runner_tasks set state='retiring' where invocation=? and state=? and container is ? returning invocation")
      .get(invocation, state, container)) continue;
    const outcome = await reconcileDockerRetirement(image, invocation, container, command);
    if (outcome !== "unknown" && await closeRunnerEgress(database, invocation, command).catch(() => false) && database.prepare("update runner_tasks set state='removed' where invocation=? and state='retiring' returning invocation")
      .get(invocation)) removed++;
  }
  return { removed, pending: rows.length - removed };
}
