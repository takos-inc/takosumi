import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import {
  runnerTaskJobMatches,
  runnerTaskRoute,
  reviewedProviderLockDigest,
  runnerTaskGuestRunId,
  sourceTaskPhase,
  RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER,
  RUNNER_TASK_REFUSAL_HEADER,
  RUNNER_TASK_REFUSAL_NONCE_HEADER,
  validRunnerTaskTicket,
  verifiedCompatibilityAttachment,
  type RunnerTaskRefusalReason,
  type RunnerTaskTicket,
} from "../shared/runner-task-protocol.ts";
import {
  readCurrentCustomerRunnerProfile,
  readCurrentCustomerRunnerTask,
  type CustomerRunnerInstance,
  type CustomerRunnerOwnerBinding,
  type CustomerRunnerProfileStatus,
  type CustomerRunnerTaskStatus,
} from "./customer-runner-owner.ts";

/** Bind this DO through a private service Worker with no public routes. The
 * binding's router must address one DO name per invocation digest. */
export interface CustomerRunnerHostEnv {
  readonly CUSTOMER_RUNNER_OWNER?: CustomerRunnerOwnerBinding;
  readonly CUSTOMER_RUNNER_IMAGE_NAME?: string;
  readonly CUSTOMER_RUNNER_IMAGE_DIGEST?: string;
  readonly CUSTOMER_RUNNER_INSTANCE?: CustomerRunnerInstance;
  readonly CUSTOMER_RUNNER_ENABLE_INTERNET?: "true" | "false";
  readonly CUSTOMER_RUNNER_LAUNCH_AUTHORITY?: "private-container-host-v1";
  readonly CUSTOMER_RUNNER_ACCOUNT_ID?: string;
}

export interface CustomerRunnerContainer {
  readonly images: Readonly<Record<string, string>>;
  readonly running: boolean;
  start(options: { image: string; instance: CustomerRunnerInstance; enableInternet: boolean;
    labels: Record<string, string> }): void;
  getTcpPort(port: number): { fetch(request: Request): Promise<Response> };
  destroy(reason?: string): Promise<void>;
}

interface Transaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

export interface CustomerRunnerHostContext {
  readonly container?: CustomerRunnerContainer;
  readonly storage: Transaction & {
    transaction<T>(operation: (txn: Transaction) => Promise<T>): Promise<T>;
    setAlarm(when: number): Promise<void>;
  };
}

type TaskState = {
  readonly invocationDigest: string;
  readonly ticket: RunnerTaskTicket;
  readonly status: "opening" | "active" | "retiring" | "retired" | "failed";
  readonly attempted: readonly string[];
  readonly submitted: boolean;
  readonly answered: boolean;
};

const ORIGIN = "https://customer-runner.internal";
const TASK_PATH = /^\/v1\/tasks\/([a-f0-9]{64})\/(verify|approval|open|retire|relay(?:\/.*)?)$/u;
const PROFILE = /^oci-[a-f0-9]{64}$/u;
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const INSTANCES = new Set(["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"]);
const MAX_TICKET_BYTES = 2_048;
const MAX_JOB_BYTES = 4 * 1024 * 1024;
const MAX_RELAY_BYTES = 64 * 1024 * 1024;
const STARTUP_MS = 30_000;
const PORT = 8080;

const REFUSALS: Readonly<Record<number, RunnerTaskRefusalReason>> = {
  400: "runner_task_request_invalid", 403: "runner_task_not_authorized", 404: "runner_task_route_unknown",
  405: "runner_task_route_unknown", 409: "runner_task_conflict", 413: "runner_task_too_large",
};

class Refusal extends Error {
  readonly reason: RunnerTaskRefusalReason;
  constructor(readonly status: number, reason?: RunnerTaskRefusalReason) {
    super("customer_runner_refused");
    this.reason = reason ?? REFUSALS[status] ?? "runner_task_host_unavailable";
  }
}
function refuse(status = 403, reason?: RunnerTaskRefusalReason): never { throw new Refusal(status, reason); }

function config(env: CustomerRunnerHostEnv) {
  const { CUSTOMER_RUNNER_IMAGE_NAME: imageName, CUSTOMER_RUNNER_IMAGE_DIGEST: imageDigest,
    CUSTOMER_RUNNER_INSTANCE: instance, CUSTOMER_RUNNER_ENABLE_INTERNET: internet,
    CUSTOMER_RUNNER_LAUNCH_AUTHORITY: launchAuthority, CUSTOMER_RUNNER_ACCOUNT_ID: accountId } = env;
  if (!imageName || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(imageName) ||
    !imageDigest || !IMAGE.test(imageDigest) || !instance || !INSTANCES.has(instance) ||
    (internet !== "true" && internet !== "false") ||
    (launchAuthority !== undefined && launchAuthority !== "private-container-host-v1") ||
    (launchAuthority === "private-container-host-v1"
      ? !accountId || !/^[a-f0-9]{32}$/u.test(accountId)
      : accountId !== undefined)) refuse(503);
  return { imageName, imageDigest, instance, enableInternet: internet === "true",
    launchAuthority, accountId };
}

function profileMatches(status: CustomerRunnerProfileStatus, expected: ReturnType<typeof config>) {
  return status.imageName === expected.imageName && status.imageDigest === expected.imageDigest &&
    status.instance === expected.instance && status.launchAuthority === expected.launchAuthority &&
    status.accountId === expected.accountId;
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") refuse(400);
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maxBytes)) refuse(413);
  if (!request.body) refuse(400);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      size += step.value.byteLength;
      if (size > maxBytes) refuse(413);
      parts.push(step.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { refuse(400); }
}

function boundedRelayBody(body: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  let size = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_RELAY_BYTES) throw new Refusal(413);
      controller.enqueue(chunk);
    },
  }));
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status,
    headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The deployed entrypoint supplies the real Cloudflare DurableObject base;
 * isolated tests pass a structural base without importing cloudflare:workers. */
export function createCustomerRunnerHost(Base: new (ctx: CustomerRunnerHostContext, env: CustomerRunnerHostEnv) => object) {
  return class CustomerRunnerHost extends Base {
    readonly #ctx: CustomerRunnerHostContext;
    readonly #env: CustomerRunnerHostEnv;

    constructor(ctx: CustomerRunnerHostContext, env: CustomerRunnerHostEnv) {
      super(ctx, env);
      this.#ctx = ctx;
      this.#env = env;
    }

    async #currentTask(digest: string): Promise<CustomerRunnerTaskStatus> {
      const task = await readCurrentCustomerRunnerTask(this.#env.CUSTOMER_RUNNER_OWNER, digest);
      if (!profileMatches(task, config(this.#env))) refuse();
      return task;
    }

    async #stored(digest: string): Promise<TaskState> {
      const state = await this.#ctx.storage.get<TaskState>("task");
      if (!state || state.invocationDigest !== digest) refuse(404);
      return state;
    }

    async #destroy(status: TaskState["status"]): Promise<void> {
      const container = this.#ctx.container;
      if (container?.running) await container.destroy();
      const old = await this.#ctx.storage.get<TaskState>("task");
      if (old) await this.#ctx.storage.put("task", { ...old, status });
    }

    async #ready(deadline: number): Promise<void> {
      const container = this.#ctx.container;
      if (!container) refuse(503);
      const end = Math.min(Date.now() + STARTUP_MS, deadline);
      while (Date.now() < end) {
        if (!container.running) refuse(503);
        const signal = AbortSignal.timeout(Math.max(1, Math.min(3_000, end - Date.now())));
        const reply = await container.getTcpPort(PORT).fetch(new Request("http://container/healthz", {
          method: "GET", redirect: "manual", signal,
        })).catch(() => undefined);
        if (reply?.status === 200 && !reply.redirected) {
          await reply.body?.cancel().catch(() => undefined);
          return;
        }
        await reply?.body?.cancel().catch(() => undefined);
        if (reply && reply.status < 500) refuse(503);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      refuse(503);
    }

    async fetch(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url);
        const route = TASK_PATH.exec(url.pathname);
        if (url.origin !== ORIGIN || url.search || url.hash || !route) refuse(404);
        const digest = `sha256:${route[1]}`;
        const action = route[2];
        if (!this.#env.CUSTOMER_RUNNER_OWNER?.fetch) refuse(503);
        if (action === "verify") {
          if (request.method !== "POST") refuse(405);
          const input = await readBoundedJson(request, MAX_TICKET_BYTES) as Record<string, unknown>;
          const profileId = `oci-${route[1]}`;
          const trusted = config(this.#env);
          if (!PROFILE.test(profileId) || input?.imageDigest !== trusted.imageDigest ||
            input?.launchAuthority !== trusted.launchAuthority ||
            typeof input.nonce !== "string" || input.nonce.length > 128) refuse();
          const profile = await readCurrentCustomerRunnerProfile(this.#env.CUSTOMER_RUNNER_OWNER, profileId);
          if (!profileMatches(profile, trusted)) refuse();
          if (trusted.launchAuthority === "private-container-host-v1") {
            const image = this.#ctx.container?.images[trusted.imageName];
            if (!image?.startsWith(`registry.cloudflare.com/${trusted.accountId}/`) ||
              !image.endsWith(`@${trusted.imageDigest}`)) refuse(503);
          }
          return json({ capability: "runner.oci.launch", profileId, imageDigest: profile.imageDigest,
            nonce: input.nonce, ...(trusted.launchAuthority ? { launchAuthority: trusted.launchAuthority,
              accountId: trusted.accountId, imageName: trusted.imageName } : {}) });
        }
        if (action === "approval") {
          if (request.method !== "POST") refuse(405);
          const input = await readBoundedJson(request, MAX_TICKET_BYTES) as Record<string, unknown>;
          if (typeof input?.nonce !== "string" || input.nonce.length > 128) refuse();
          const task = await this.#currentTask(digest);
          return json({ nonce: input.nonce, invocationDigest: digest, executionApproved: true,
            spendingApproved: true, approvalId: task.approvalId, expiresAt: task.expiresAt });
        }
        if (action === "open") {
          if (request.method !== "POST") refuse(405);
          const input = await readBoundedJson(request, MAX_TICKET_BYTES);
          const task = await this.#currentTask(digest);
          if (!validRunnerTaskTicket(input, { profileId: task.profileId,
            imageDigest: task.imageDigest, now: Date.now() })) refuse(400);
          const ticket = input;
          if (ticket.runId !== task.invocation.runId || ticket.planRunId !== task.invocation.planRunId ||
            ticket.phase !== task.invocation.phase || ticket.approvalDigest !== await stableJsonDigest(task.approvalId) ||
            ticket.expiresAt > task.expiresAt) refuse();
          const container = this.#ctx.container;
          const trusted = config(this.#env);
          const selectedImage = container?.images[trusted.imageName];
          if (await this.#ctx.storage.get<TaskState>("task")) refuse(409);
          if (!container || container.running || !selectedImage ||
            !selectedImage.endsWith(`@${trusted.imageDigest}`) ||
            (trusted.launchAuthority === "private-container-host-v1" &&
              !selectedImage.startsWith(`registry.cloudflare.com/${trusted.accountId}/`))) refuse(503);
          await this.#ctx.storage.transaction(async (txn) => {
            if (await txn.get<TaskState>("task")) refuse(409);
            await txn.put<TaskState>("task", { invocationDigest: digest, ticket,
              status: "opening", attempted: [], submitted: false, answered: false });
          });
          try {
            await this.#ctx.storage.setAlarm(ticket.expiresAt);
            container.start({ image: selectedImage, instance: trusted.instance,
              enableInternet: trusted.enableInternet, labels: { task: route[1]! } });
            await this.#ready(ticket.expiresAt);
            const current = await this.#currentTask(digest);
            if (current.approvalId !== task.approvalId || current.expiresAt < ticket.expiresAt) refuse();
            await this.#ctx.storage.put("task", { invocationDigest: digest, ticket,
              status: "active", attempted: [], submitted: false, answered: false } satisfies TaskState);
          } catch {
            await this.#destroy("failed").catch(() => undefined);
            refuse(503);
          }
          return json({ runId: ticket.runId, profileId: ticket.profileId,
            imageDigest: ticket.imageDigest, isolation: "single-run", invocationDigest: digest }, 201);
        }
        if (action === "retire") {
          if (request.method !== "POST") refuse(405);
          const state = await this.#stored(digest);
          if (state.status === "retired") return new Response(null, { status: 204 });
          if (state.submitted && !state.answered &&
            (state.ticket.phase === "apply" || state.ticket.phase === "destroy")) refuse(409);
          await this.#ctx.storage.put("task", { ...state, status: "retiring" });
          try { await this.#destroy("retired"); }
          catch { await this.#ctx.storage.setAlarm(Date.now() + 60_000); refuse(503); }
          return new Response(null, { status: 204 });
        }
        if (action?.startsWith("relay/")) {
          if (!["GET", "POST", "PUT"].includes(request.method)) refuse(405);
          const state = await this.#stored(digest);
          if (state.status !== "active" || Date.now() >= state.ticket.expiresAt) refuse();
          const task = await this.#currentTask(digest);
          const ticket = state.ticket;
          if (!validRunnerTaskTicket(ticket, { profileId: task.profileId,
            imageDigest: task.imageDigest, now: Date.now() }) ||
            ticket.runId !== task.invocation.runId || ticket.phase !== task.invocation.phase ||
            ticket.approvalDigest !== await stableJsonDigest(task.approvalId) ||
            ticket.expiresAt > task.expiresAt) refuse();
          const path = action.slice("relay".length);
          const kind = runnerTaskRoute(ticket, path, request.method);
          if (!kind) refuse(404);
          let submittedLockDigest: string | undefined;
          if (kind === "submit") {
            const envelope = await readBoundedJson(request.clone(), MAX_JOB_BYTES);
            if (!runnerTaskJobMatches(ticket, path, envelope, task.invocation)) refuse(400, "runner_task_job_mismatch");
            if (!sourceTaskPhase(ticket.phase)) {
              const digestValue = reviewedProviderLockDigest(envelope);
              const marker = request.headers.get(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER);
              const job = (envelope as { request: Record<string, unknown> }).request;
              const guestRunId = runnerTaskGuestRunId(ticket, job);
              const restorePath = guestRunId && `PUT /runs/${guestRunId}/provider-lockfile/restore`;
              const restoreAttempts = state.attempted.filter(item => item.endsWith("/provider-lockfile/restore"));
              if (!guestRunId || (envelope as { runId?: unknown }).runId !== guestRunId || path !== `/runs/${guestRunId}` ||
                digestValue === null || (digestValue === undefined
                  ? marker !== null || restoreAttempts.length !== 0
                  : marker !== digestValue || !restorePath || restoreAttempts.length !== 1 ||
                    !state.attempted.includes(restorePath))) refuse(400);
              submittedLockDigest = digestValue ?? undefined;
            }
          }
          let attachment: Uint8Array | undefined;
          if (kind === "prepare" && ticket.phase === "compatibility_check" &&
            path === `/runs/${ticket.runId}/source-archive/restore`) {
            if (!task.invocation.sourceArchiveDigest) refuse();
            attachment = await verifiedCompatibilityAttachment(request, task.invocation.sourceArchiveDigest);
            if (!attachment) refuse(400);
            const current = await this.#currentTask(digest);
            if (current.approvalId !== task.approvalId || current.expiresAt < ticket.expiresAt) refuse();
          }
          if (kind === "prepare" || kind === "submit") {
            await this.#ctx.storage.transaction(async (txn) => {
              const current = await txn.get<TaskState>("task");
              if (!current || current.status !== "active" || current.invocationDigest !== digest ||
                current.submitted || current.attempted.includes(`${request.method} ${path}`)) refuse(409);
              await txn.put<TaskState>("task", { ...current,
                attempted: [...current.attempted, `${request.method} ${path}`],
                submitted: kind === "submit" || current.submitted });
            });
          }
          if (!this.#ctx.container?.running) refuse(503);
          const headers = new Headers();
          for (const key of ["content-type", "x-takosumi-plan-digest", "x-takosumi-runner-budget-ms",
            "x-takosumi-private-run-files-sequence"]) {
            const value = request.headers.get(key);
            if (value !== null) headers.set(key, value);
          }
          headers.delete(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER);
          if (submittedLockDigest) headers.set(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER, submittedLockDigest);
          const signal = AbortSignal.any([request.signal,
            AbortSignal.timeout(Math.max(1, ticket.expiresAt - Date.now()))]);
          const target = new Request(`http://container${path}`, {
            method: request.method, headers, redirect: "manual", signal,
            body: attachment ? new Uint8Array(attachment) : boundedRelayBody(request.body),
            ...(attachment || request.body ? { duplex: "half" } : {}),
          } as RequestInit);
          const reply = await this.#ctx.container.getTcpPort(PORT).fetch(target);
          if (reply.redirected || (reply.status >= 300 && reply.status < 400)) refuse(503);
          if (kind === "submit") {
            const current = await this.#stored(digest);
            await this.#ctx.storage.put("task", { ...current, answered: true });
          }
          return reply;
        }
        refuse(404);
      } catch (error) {
        const { status, reason } = error instanceof Refusal ? error : new Refusal(503);
        const action = TASK_PATH.exec(new URL(request.url).pathname)?.[2]?.split("/")[0];
        console.warn("Customer Runner Host refused a request", { action, status, reason });
        const nonce = request.headers.get(RUNNER_TASK_REFUSAL_NONCE_HEADER);
        return new Response(null, { status, headers: { "cache-control": "no-store",
          ...(nonce && /^[a-f0-9-]{36}$/u.test(nonce)
            ? { [RUNNER_TASK_REFUSAL_HEADER]: `${nonce} ${reason}` } : {}) } });
      }
    }

    async alarm(): Promise<void> {
      const state = await this.#ctx.storage.get<TaskState>("task");
      if (!state || state.status === "retired" || state.status === "failed") return;
      if (Date.now() < state.ticket.expiresAt && state.status !== "retiring") {
        await this.#ctx.storage.setAlarm(state.ticket.expiresAt);
        return;
      }
      await this.#ctx.storage.put("task", { ...state, status: "retiring" });
      try { await this.#destroy("retired"); }
      catch { await this.#ctx.storage.setAlarm(Date.now() + 60_000); }
    }
  };
}
