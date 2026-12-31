/** Optional one-to-one transport between two separately managed Cloudflare
 * accounts. Neither existing private Worker becomes an Internet endpoint.
 * Only the named local Service Binding can send. The public receiver must also
 * be behind a dedicated Access Service Auth application for this one peer. */
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { verifyRunnerAccessAssertion, type RunnerAccessAudience } from "./customer-runner-access.ts";
import { RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER } from "../shared/runner-task-protocol.ts";
import { CUSTOMER_RUNNER_OWNER_ORIGIN } from "./customer-runner-owner.ts";

export interface RunnerLinkEnv {
  readonly RUNNER_LINK_CONFIG: string;
  readonly RUNNER_LINK_PIN: string;
  readonly RUNNER_LINK_SECRET: string;
  readonly RUNNER_LINK_PRIVATE: { fetch(request: Request): Promise<Response> };
}

interface Config {
  readonly local: "control" | "customer";
  readonly accountId: string;
  readonly peerAccountId: string;
  readonly origin: string;
  readonly peerOrigin: string;
  readonly linkId: string;
  readonly access: RunnerAccessAudience;
  readonly peerAccess: RunnerAccessAudience;
}

const path = "/v1/runner-link";
const taskOrigin = "https://customer-runner.internal";
const submitRoute = /^\/v1\/tasks\/[a-f0-9]{64}\/relay\/runs\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const requestHeaders = ["content-type", "x-takosumi-plan-digest",
  "x-takosumi-runner-budget-ms", "x-takosumi-private-run-files-sequence"];
const replyHeaders = ["content-type", "x-takosumi-runner-startup-seconds", "x-takosumi-runner-mutation-indeterminate"];
const maxArtifact = 64 * 1024 * 1024;
const clientId = /^[a-f0-9]{32}\.access$/u;
const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const httpsOrigin = new RegExp("^https://(?:" + label + "\\.)+[a-z]{2,63}$", "u");

function endpoint(value: unknown): value is string {
  return typeof value === "string" && value.length <= 261 && httpsOrigin.test(value) &&
    !/\.(?:internal|localhost|local|onion|arpa|cloudflareaccess\.com)$/u.test(value) &&
    new URL(value).origin === value;
}

function accessMatches(value: RunnerAccessAudience | undefined): value is RunnerAccessAudience {
  return !!value && Object.keys(value).sort().join() === "audience,clientId,issuer" &&
    typeof value.issuer === "string" &&
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/u.test(value.issuer) &&
    typeof value.audience === "string" && /^[a-f0-9]{64}$/u.test(value.audience) &&
    typeof value.clientId === "string" && clientId.test(value.clientId);
}

function parseConfig(input: string): Config {
  if (typeof input !== "string" || input.length > 4096) throw new Error("Invalid Runner link");
  let c: Config;
  try { c = JSON.parse(input) as Config; } catch { throw new Error("Invalid Runner link"); }
  if (!c || Object.keys(c).sort().join() !== "access,accountId,linkId,local,origin,peerAccess,peerAccountId,peerOrigin" ||
    (c.local !== "control" && c.local !== "customer") ||
    ![c.accountId, c.peerAccountId, c.linkId].every(id => typeof id === "string" && /^[a-f0-9]{32}$/u.test(id)) ||
    new Set([c.accountId, c.peerAccountId, c.linkId]).size !== 3 ||
    !endpoint(c.origin) || !endpoint(c.peerOrigin) || c.origin === c.peerOrigin ||
    !accessMatches(c.access) || !accessMatches(c.peerAccess) ||
    c.access.clientId === c.peerAccess.clientId || c.access.audience === c.peerAccess.audience ||
    c.access.issuer === c.peerAccess.issuer) throw new Error("Invalid Runner link");
  return c;
}

function pinFor(c: Config): Promise<string> {
  const here = [c.accountId, c.origin, c.access], there = [c.peerAccountId, c.peerOrigin, c.peerAccess];
  const [control, customer] = c.local === "control" ? [here, there] : [there, here];
  return stableJsonDigest(["takosumi.runner-link.v1", c.linkId, control, customer]);
}

/** Provisioning only. Compare both owners' independent, non-secret
 * descriptions before injecting either side's outbound credential. */
export async function runnerLinkPin(controlJson: string, customerJson: string): Promise<string> {
  const control = parseConfig(controlJson);
  const customer = parseConfig(customerJson);
  const pin = await pinFor(control);
  if (control.local !== "control" || customer.local !== "customer" ||
    pin !== await pinFor(customer)) throw new Error("Runner link mismatch");
  return pin;
}

async function readConfig(env: RunnerLinkEnv): Promise<Config | undefined> {
  if (!env || typeof env.RUNNER_LINK_SECRET !== "string" || !/^[A-Za-z0-9_-]{32,256}$/u.test(env.RUNNER_LINK_SECRET) ||
    typeof env.RUNNER_LINK_PRIVATE?.fetch !== "function") return;
  const c = parseConfig(env.RUNNER_LINK_CONFIG);
  return await pinFor(c) === env.RUNNER_LINK_PIN ? c : undefined;
}

function refuse(status: number, nonce?: string) {
  const headers = new Headers({ "cache-control": "no-store" });
  if (nonce) headers.set("x-runner-response", nonce);
  return new Response(null, { status, headers });
}

function selected(source: Headers, keys: readonly string[]) {
  const headers = new Headers();
  for (const key of keys) {
    const value = source.get(key);
    if (value !== null) {
      if (value.length > 256) throw new Error("Invalid runner metadata");
      headers.set(key, value);
    }
  }
  return headers;
}

function outboundHeaders(source: Headers, method: string, route: string) {
  const headers = selected(source, requestHeaders);
  const marker = source.get(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER);
  if (marker !== null) {
    if (method !== "POST" || !submitRoute.test(route) || !/^sha256:[a-f0-9]{64}$/u.test(marker)) {
      throw new Error("Invalid Runner restore metadata");
    }
    headers.set(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER, marker);
  }
  return headers;
}

/** Transport ceiling only. The private Host still checks the actual Run,
 * phase, ticket, ownership and once-only submission before dispatch. */
function requestLimit(owner: boolean, method: string, route: string): number | undefined {
  if (owner) return method === "POST" &&
    (route === "/v1/runner-owner/profile" || route === "/v1/runner-owner/task") ? 1024 : undefined;
  const match = /^\/v1\/tasks\/[a-f0-9]{64}\/(.*)$/u.exec(route);
  if (!match) return;
  const action = match[1]!;
  if (method === "POST" && ["verify", "approval", "open"].includes(action)) return 2048;
  if ((method === "POST" && action === "retire") || (method === "GET" && action === "relay/healthz")) return 0;
  const run = /^relay\/runs\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(\/.*)?$/u.exec(action);
  if (!run) return;
  const suffix = run[1] ?? "";
  if (method === "POST" && (!suffix || suffix === "/plan-state-metadata")) return 4 * 1024 * 1024;
  if (method === "PUT" && ["/provider-lockfile/restore", "/source-archive/restore",
    "/artifacts/tfplan", "/artifacts/tfstate"].includes(suffix)) return maxArtifact;
  if (method === "GET" && /^\/artifacts\/(?:tfplan|tfplan-json|tfstate|tf-lockfile|source-archive)$/u.test(suffix)) return 0;
}

/** Keep artifact uploads streaming. Never clone, redirect, cache or replay a
 * control request. A read failure after submit leaves the original task for
 * the existing owner recovery flow. */
function body(source: Request | Response, limit: number) {
  const size = source.headers.get("content-length");
  if ((size !== null && (!/^\d+$/u.test(size) || Number(size) > limit)) ||
    source.bodyUsed || (source.body && limit === 0)) throw new Error("Invalid runner body");
  if (!source.body) return null;
  let bytes = 0;
  return source.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, stream) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw new Error("Runner transfer limit");
      stream.enqueue(chunk);
    },
  }));
}

async function transfer(url: string, method: string, request: Request, headers: Headers, limit: number) {
  let payload: ReadableStream<Uint8Array> | null = null;
  if (limit === 0 && request.body) {
    // Some HTTP stacks present an empty POST as a zero-length stream. Never
    // construct a GET with a body or silently discard an unexpected payload.
    const reader = request.body.getReader();
    try {
      if (!(await reader.read()).done) throw new Error("Unexpected Runner body");
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } else {
    payload = body(request, limit);
  }
  if (request.signal.aborted) throw new Error("Runner request cancelled");
  return new Request(url, {
    method, headers, body: payload, redirect: "manual", signal: request.signal,
    ...(payload ? { duplex: "half" as const } : {}),
  });
}

async function response(reply: Response, owner: boolean, submit: boolean, peerAccountId?: string, nonce?: string) {
  if (reply.redirected || reply.status < 200 || (reply.status >= 300 && reply.status < 400) ||
    reply.headers.has("location")) {
    void reply.body?.cancel().catch(() => undefined);
    return refuse(502);
  }
  const json = reply.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
  // Provider failure responses may carry the evidence needed for saving
  // partially applied State. No other failure body crosses the link.
  if (!reply.ok && !(submit && json)) {
    void reply.body?.cancel().catch(() => undefined);
    return refuse(reply.status, nonce);
  }
  const headers = selected(reply.headers, replyHeaders);
  if (nonce) headers.set("x-runner-response", nonce);
  headers.set("cache-control", "no-store, no-transform");
  const stream = body(reply, owner ? 16 * 1024 : maxArtifact);
  if (peerAccountId) {
    // Keep the proof on the control side until the binding and the approved
    // peer agree. A mistakenly bound authority must not leak another task.
    const payload = new Uint8Array(await new Response(stream).arrayBuffer());
    const proof = json && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    if (reply.status !== 200 || !proof || proof.launchAuthority !== "private-container-host-v1" ||
      proof.accountId !== peerAccountId) return refuse(403, nonce);
    return new Response(payload, { status: 200, headers });
  }
  return new Response(stream, { status: reply.status, headers });
}

/** Outbound requests arrive only over the local named binding. The Web
 * account reaches the task Host, the customer reaches the owner read API. */
export async function forwardCustomerRunner(
  request: Request, env: RunnerLinkEnv, network: typeof fetch = fetch,
): Promise<Response> {
  let submit = false;
  try {
    const c = await readConfig(env);
    if (!c || request.signal.aborted) return refuse(503);
    const owner = c.local === "customer";
    const url = new URL(request.url);
    const limit = requestLimit(owner, request.method, url.pathname);
    const expected = owner ? CUSTOMER_RUNNER_OWNER_ORIGIN : taskOrigin;
    if (limit === undefined || request.url !== expected + url.pathname) return refuse(404);
    const nonce = crypto.randomUUID();
    const headers = outboundHeaders(request.headers, request.method, url.pathname);
    headers.set("CF-Access-Client-Id", c.peerAccess.clientId);
    headers.set("CF-Access-Client-Secret", env.RUNNER_LINK_SECRET);
    headers.set("x-runner-pair", env.RUNNER_LINK_PIN);
    headers.set("x-runner-request", nonce);
    headers.set("x-runner-operation", request.method + " " + url.pathname);
    const outgoing = await transfer(c.peerOrigin + path, "POST", request, headers, limit);
    submit = request.method === "POST" && submitRoute.test(url.pathname);
    const upstream = await network(outgoing);
    if (request.signal.aborted || upstream.headers.get("x-runner-response") !== nonce) {
      void upstream.body?.cancel().catch(() => {});
      throw new Error("Unconfirmed Runner response");
    }
    const reply = await response(upstream, owner, submit);
    if (submit && !reply.ok && !reply.body) throw new Error("Unconfirmed Runner submission");
    return reply;
  } catch {
    // A transport failure after sending a job is never a definite rejection.
    // Preserve the existing relay's indeterminate-mutation recovery path.
    if (submit) throw new Error("Runner submission outcome unknown");
    return refuse(503);
  }
}

/** Dedicated Access-protected public entry. No browser login, bearer from
 * the caller, custom upstream URL or grant supplied by the caller is trusted. */
export async function receiveCustomerRunner(
  request: Request, env: RunnerLinkEnv, fetchKeys?: typeof fetch,
): Promise<Response> {
  try {
    const c = await readConfig(env);
    if (!c || request.signal.aborted) return refuse(503);
    if (request.method !== "POST" || request.url !== c.origin + path) return refuse(404);
    const owner = c.local === "control";
    const operation = /^(GET|PUT|POST) (\/[a-zA-Z0-9._/-]{1,384})$/u.exec(request.headers.get("x-runner-operation") ?? "");
    const nonce = request.headers.get("x-runner-request");
    if (!operation || !nonce || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(nonce) ||
      request.headers.get("x-runner-pair") !== env.RUNNER_LINK_PIN) return refuse(403);
    const method = operation[1]!, route = operation[2]!;
    const limit = requestLimit(owner, method, route);
    if (limit === undefined) return refuse(404);
    if (!(await verifyRunnerAccessAssertion(request, c.access, fetchKeys)) || request.signal.aborted) return refuse(403);
    const destination = (owner ? CUSTOMER_RUNNER_OWNER_ORIGIN : taskOrigin) + route;
    const local = await transfer(destination, method, request, outboundHeaders(request.headers, method, route), limit);
    const result = await env.RUNNER_LINK_PRIVATE.fetch(local);
    return await response(result, owner, method === "POST" && submitRoute.test(route), owner ? c.peerAccountId : undefined, nonce);
  } catch {
    return refuse(503);
  }
}
