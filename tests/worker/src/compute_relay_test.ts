import { expect, test } from "bun:test";
import {
  createOpenTofuRunnerRelayClass, forwardRemoteRunnerRequest,
  LocalContainerRuntime, parseRemoteRunnerTarget,
} from "../../../worker/src/connection_run_relay.ts";
import { REMOTE_RUNNER_AUTH_HEADER, REMOTE_RUNNER_URL_HEADER } from "../../../worker/src/takoform_ephemeral_runner.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";

const task = "a".repeat(64);
const attempt = "12345678-1234-4123-8123-123456789abc";
const token = "b".repeat(64);
const privateBase = `https://execution.internal/v1/tasks/${task}/${attempt}/relay`;

function context() {
  const values = new Map<string, unknown>();
  const storage = {
    async get<T = unknown>(key: string): Promise<T | undefined> { return values.get(key) as T | undefined; },
    async put<T = unknown>(key: string, value: T): Promise<void> { values.set(key, value); },
    async delete(key: string): Promise<boolean> { return values.delete(key); },
    async list<T = unknown>(): Promise<Map<string, T>> { return new Map(values as Map<string, T>); },
    async transaction<T>(fn: (tx: typeof storage) => Promise<T>): Promise<T> { return fn(storage); },
    async getAlarm(): Promise<number | null> { return null; },
    async setAlarm(): Promise<void> {},
    async sync(): Promise<void> {},
  };
  return { storage };
}

const runRequest = (runId: string, remote = privateBase, auth = token) =>
  new Request(`https://opentofu-runner.internal/runs/${runId}`, {
    method: "POST", headers: { "content-type": "application/json",
      [REMOTE_RUNNER_URL_HEADER]: remote, [REMOTE_RUNNER_AUTH_HEADER]: auth },
    body: JSON.stringify({ kind: "takosumi.opentofu-run@v1", action: "source_sync",
      runId, request: { action: "source_sync", runId, source: {
        url: "https://example.test/repo.git", ref: "main", path: "." }, archiveRef: "archive" } }),
  });

test("private compute target requires exact canonical task, attempt and ephemeral token", () => {
  const target = parseRemoteRunnerTarget(privateBase, token, ["run_1", "plan_1"]);
  expect(target.privateBinding).toBe(true);
  expect(target.baseUrl.href).toBe(privateBase);
  expect([...target.runIds]).toEqual(["run_1", "plan_1"]);
  for (const [url, auth] of [
    [`${privateBase}/`, token], [privateBase.replace(task, "A".repeat(64)), token],
    [privateBase.replace(attempt, "12345678-1234-1123-8123-123456789abc"), token],
    [privateBase + "?next=evil", token], ["https://execution.internal/healthz", token],
    [privateBase, "bad"], [" " + privateBase, token], [privateBase, token + " "],
  ]) expect(() => parseRemoteRunnerTarget(url!, auth!, ["run_1"])).toThrow();
  expect(() => parseRemoteRunnerTarget(privateBase, token, ["run/other"])).toThrow();
  expect(() => parseRemoteRunnerTarget("https://127.0.0.1", token, ["run_1"])).toThrow();
  expect(() => parseRemoteRunnerTarget("https://other.internal", token, ["run_1"])).toThrow();
});

test("private compute relay preserves prefix, strips supplied authority and never uses global fetch", async () => {
  const target = parseRemoteRunnerTarget(privateBase, token, ["run_1", "plan_1"]);
  const seen: string[] = [];
  const binding = { async fetch(request: Request) {
    seen.push(request.url);
    expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(request.headers.get("cookie")).toBeNull();
    expect(request.headers.get("x-takosumi-stored-run-lease")).toBeNull();
    expect(request.headers.get(REMOTE_RUNNER_URL_HEADER)).toBeNull();
    expect(request.headers.get(REMOTE_RUNNER_AUTH_HEADER)).toBeNull();
    expect(request.headers.get("content-type")).toBe("application/json");
    return Response.json({ ok: true });
  } };
  const publicFetch = (async () => { throw Error("global fetch used"); }) as typeof fetch;
  const request = (path: string) => new Request(`https://opentofu-runner.internal${path}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer hostile",
      cookie: "secret", "x-takosumi-stored-run-lease": "secret",
      [REMOTE_RUNNER_URL_HEADER]: "https://evil.example", [REMOTE_RUNNER_AUTH_HEADER]: "secret" }, body: "{}",
  });
  expect((await forwardRemoteRunnerRequest(target, request("/runs/run_1"), binding, publicFetch)).status).toBe(200);
  expect(seen).toEqual([`${privateBase}/runs/run_1`]);
  await expect(forwardRemoteRunnerRequest(target, request("/runs/other"), binding, publicFetch)).rejects.toThrow();
  await expect(forwardRemoteRunnerRequest(target,
    new Request("https://other.example/runs/run_1", { method: "POST", body: "{}" }),
    binding, publicFetch)).rejects.toThrow();
  await expect(forwardRemoteRunnerRequest(target, request("/sources/other"), binding, publicFetch)).rejects.toThrow();
  await expect(forwardRemoteRunnerRequest(target,
    new Request("https://opentofu-runner.internal/runs/run_1/artifacts/tfstate", { method: "POST", body: "{}" }),
    binding, publicFetch)).rejects.toThrow();
  await expect(forwardRemoteRunnerRequest(target, request("/runs/run_1?next=evil"), binding, publicFetch)).rejects.toThrow();
  await expect(forwardRemoteRunnerRequest(target, request("/healthz"), undefined, publicFetch)).rejects.toThrow();
  expect(seen).toHaveLength(1);
  await expect(forwardRemoteRunnerRequest(target,
    new Request("https://opentofu-runner.internal/healthz"),
    { fetch: async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }) },
    publicFetch)).rejects.toThrow("redirect refused");
});

test("ordinary self-host Runner still works without private execution binding", async () => {
  const target = parseRemoteRunnerTarget("https://runner.example.com/custom/path", "self-host-token", ["run_1"]);
  expect(target.privateBinding).toBe(false);
  let seen = "";
  const publicFetch = (async (request: Request) => {
    seen = request.url;
    expect(request.headers.get("authorization")).toBe("Bearer self-host-token");
    expect(request.headers.get("cookie")).toBeNull();
    return Response.json({ ok: true });
  }) as typeof fetch;
  expect((await forwardRemoteRunnerRequest(target,
    new Request("https://opentofu-runner.internal/runs/run_1", { method: "POST",
      headers: { cookie: "private" }, body: "{}" }), undefined, publicFetch)).status).toBe(200);
  expect(seen).toBe("https://runner.example.com/runs/run_1");
});

test("Run relay rejects malformed private targets and missing binding before guest dispatch", async () => {
  let localCalls = 0;
  class SpyContainer extends LocalContainerRuntime<CloudflareWorkerEnv> {
    override containerFetch(): Promise<Response> {
      localCalls++;
      return Promise.resolve(Response.json({ leaked: true }));
    }
  }
  const Relay = createOpenTofuRunnerRelayClass(SpyContainer, { containerRuntimeAvailable: true });
  const relay = new Relay(context(), { TAKOSUMI_TAKOFORM_RUNNER_MODE: "required" } as CloudflareWorkerEnv);
  expect((await relay.fetch(runRequest("run_1", privateBase, "invalid"))).status).toBe(400);
  expect((await relay.fetch(runRequest("run_1"))).status).toBe(503);
  expect(localCalls).toBe(0);
});

test("one private Run cannot reuse another Run's target during overlap or after completion", async () => {
  class SpyContainer extends LocalContainerRuntime<CloudflareWorkerEnv> {
    override containerFetch(): Promise<Response> { throw Error("local Container used"); }
  }
  let signalHealth!: () => void;
  let releaseHealth!: () => void;
  const healthStarted = new Promise<void>(resolve => { signalHealth = resolve; });
  const healthGate = new Promise<void>(resolve => { releaseHealth = resolve; });
  const requests: string[] = [];
  const binding = { async fetch(request: Request) {
    requests.push(request.url);
    if (new URL(request.url).pathname.endsWith("/healthz")) {
      signalHealth();
      await healthGate;
      return Response.json({ ok: true });
    }
    return Response.json({ status: "failed", errorCode: "runner_rejected", retryable: false }, { status: 400 });
  } };
  const Relay = createOpenTofuRunnerRelayClass(SpyContainer, { containerRuntimeAvailable: true });
  const relay = new Relay(context(), { TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_EXECUTION_HOST: binding } as CloudflareWorkerEnv);
  const first = relay.fetch(runRequest("run_1"));
  const racing = relay.fetch(runRequest("run_2"));
  await healthStarted;
  expect((await racing).status).toBe(409);
  expect((await relay.fetch(runRequest("run_2"))).status).toBe(409);
  expect((await relay.fetch(new Request("https://opentofu-runner.internal/runs/other/progress"))).status).toBe(409);
  expect((await relay.fetch(new Request("https://opentofu-runner.internal/runs/run_1/progress"))).status).toBe(200);
  expect(requests.every(url => url.includes(`${privateBase}/`))).toBe(true);
  releaseHealth();
  await first;
  await expect(relay.containerFetch(new Request("https://opentofu-runner.internal/healthz")))
    .rejects.toThrow("Takoserver remote runner target is required");
});

test("only canonical production organization targets reach the private relay", async () => {
  const org = "org_wb_" + "b".repeat(32);
  const scoped = privateBase.replace("/v1/tasks/", "/v1/organizations/" + org + "/tasks/");
  for (const malformed of [scoped.replace(org, org + "/../" + org), scoped.replace(org, "other"),
    scoped.replace(org, org.toUpperCase()), scoped.replace(org, org + "%2Ffoo"),
    scoped.replace("internal/", "internal:443/"), scoped + "?", scoped + "#"]) {
    expect(() => parseRemoteRunnerTarget(malformed, token, ["run_1"])).toThrow();
  }
  const target = parseRemoteRunnerTarget(scoped, token, ["run_1"]);
  const paths: string[] = [];
  const binding = { async fetch(req: Request) { paths.push(req.url); return Response.json({ ok: true }); } };
  const external = (async () => { throw Error("private relay cannot call public fetch"); }) as typeof fetch;
  expect((await forwardRemoteRunnerRequest(target, runRequest("run_1", scoped), binding, external)).status).toBe(200);
  expect(paths).toEqual([scoped + "/runs/run_1"]);
  await expect(forwardRemoteRunnerRequest(target, runRequest("run_1", scoped), undefined, external)).rejects.toThrow();
  const Relay = createOpenTofuRunnerRelayClass(LocalContainerRuntime, { containerRuntimeAvailable: false });
  for (const [environment, wrong] of [["production", privateBase], ["staging", scoped]] as const) {
    const relay = new Relay(context(), { TAKOSUMI_ENVIRONMENT: environment, TAKOSUMI_EXECUTION_HOST: binding,
      TAKOSUMI_TAKOFORM_RUNNER_MODE: "required" } as CloudflareWorkerEnv);
    expect((await relay.fetch(runRequest("run_1", wrong))).status).toBe(400);
  }
  expect(paths).toHaveLength(1);
});
