import { expect, test } from "bun:test";
import { forwardCustomerRunner, receiveCustomerRunner, runnerLinkPin, type RunnerLinkEnv } from "../../../deploy/cloudflare/customer-runner-link.ts";
import { RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER as lock } from "../../../deploy/shared/runner-task-protocol.ts";

const here = "https://control.example.test", there = "https://customer.example.test";
const access = { issuer: "https://control-test.cloudflareaccess.com",
  audience: "a".repeat(64), clientId: "1".repeat(32) + ".access" };
const peerAccess = { issuer: "https://customer-test.cloudflareaccess.com",
  audience: "b".repeat(64), clientId: "2".repeat(32) + ".access" };
const control = { local: "control", accountId: "a".repeat(32), peerAccountId: "b".repeat(32),
  linkId: "c".repeat(32), origin: here, peerOrigin: there, access, peerAccess };
const customer = { ...control, local: "customer", accountId: control.peerAccountId, peerAccountId: control.accountId,
  origin: there, peerOrigin: here, access: peerAccess, peerAccess: access };
const task = "/v1/tasks/" + "7".repeat(64);
const origin = "https://customer-runner.internal";
const run = origin + task + "/relay/runs/import_1";
const config = JSON.stringify(control);
const customerConfig = JSON.stringify(customer);
async function environment(): Promise<RunnerLinkEnv> {
  return { RUNNER_LINK_CONFIG: config, RUNNER_LINK_PIN: await runnerLinkPin(config, customerConfig),
    RUNNER_LINK_SECRET: "e".repeat(48),
    RUNNER_LINK_PRIVATE: { async fetch() { throw new Error("Unexpected local binding call"); } } };
}

test("pairing requires independent agreement and refuses changed destinations before sending credentials", async () => {
  const env = await environment();
  let attempts = 0;
  const network = async () => { attempts++; return new Response(null, { status: 401 }); };
  for (const change of [{ peerOrigin: "https://typo.example.test" }, { origin: there }, { peerAccountId: control.accountId },
    { peerAccess: { ...peerAccess, audience: "3".repeat(64) } }, { access: peerAccess }, { local: "customer" },
    { linkId: "d".repeat(32) }, { peerOrigin: "https://localhost" }, { extra: true }]) {
    const changed = JSON.stringify({ ...control, ...change });
    await expect(runnerLinkPin(changed, customerConfig)).rejects.toThrow();
    const response = await forwardCustomerRunner(new Request(origin + task + "/verify", { method: "POST" }),
      { ...env, RUNNER_LINK_CONFIG: changed }, network);
    expect(response.status).toBe(503);
  }
  const aborted = AbortSignal.abort();
  const requests = [new Request(origin + task + "/verify", { method: "POST", signal: aborted }),
    new Request(here + task + "/verify", { method: "POST" }), new Request(run + "?other=1", { method: "POST" }),
    new Request(origin + task + "/open"), new Request(origin + task + "/approve", { method: "POST" }),
    new Request(origin + "/v1/runner-owner/task", { method: "POST" }),
    new Request(origin + task + "/open", { method: "POST", headers: { "content-length": "2049" } }),
    new Request(origin + task + "/retire", { method: "POST", body: "unexpected" }),
    new Request(run, { method: "POST", headers: { [lock]: "wrong" } }),
    new Request(run + "/artifacts/tfplan", { headers: { [lock]: "sha256:" + "a".repeat(64) } })];
  for (const request of requests) expect((await forwardCustomerRunner(request, env, network)).ok).toBe(false);
  expect(attempts).toBe(0);
});

test("only expected protocol fields travel and a confirmed partial-apply response reaches State recovery", async () => {
  const env = await environment();
  const digest = "sha256:" + "5".repeat(64);
  const input = new Request(run, { method: "POST", body: "{}", headers: { "content-type": "application/json",
    [lock]: digest, cookie: "browser", authorization: "ambient", "cf-access-jwt-assertion": "from-browser",
    "x-runner-request": "ambient", "x-runner-pair": "other", "x-random": "secret" } });
  const failure = { providerExecutionFailure: { kind: "provider_execution_failed" } };
  const response = await forwardCustomerRunner(input, env, async (outgoing) => {
    if (!(outgoing instanceof Request)) throw new Error("Expected Request");
    expect(outgoing.url).toBe(there + "/v1/runner-link");
    expect(outgoing.redirect).toBe("manual");
    expect(outgoing.headers.get("x-runner-pair")).toBe(env.RUNNER_LINK_PIN);
    expect(outgoing.headers.get(lock)).toBe(digest);
    for (const field of ["cookie", "authorization", "cf-access-jwt-assertion", "x-random"]) expect(outgoing.headers.has(field)).toBe(false);
    const nonce = outgoing.headers.get("x-runner-request")!;
    expect(nonce).not.toBe("ambient");
    expect(await outgoing.text()).toBe("{}");
    return Response.json(failure, { status: 409, headers: { "x-runner-response": nonce, "set-cookie": "opaque",
      "x-random": "private", "x-takosumi-runner-mutation-indeterminate": "1" } });
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual(failure);
  expect(response.headers.get("x-takosumi-runner-mutation-indeterminate")).toBe("1");
  expect(response.headers.get("cache-control")).toContain("no-store");
  for (const field of ["set-cookie", "x-random", "x-runner-response"]) expect(response.headers.has(field)).toBe(false);
});

test("an uncertain submit is never resolved by a retry, a login page or cached evidence", async () => {
  const env = await environment();
  let count = 0;
  for (const failure of ["connection", "stale", "redirect", "login", "refusal"]) {
    const job = new Request(run, { method: "POST", body: "{}" });
    await expect(forwardCustomerRunner(job, env, async (outgoing) => {
      count++;
      if (failure === "connection") throw new Error("reply lost");
      const headers = new Headers({ "x-runner-response": (outgoing as Request).headers.get("x-runner-request")! });
      if (failure === "stale") headers.set("x-runner-response", crypto.randomUUID());
      if (failure === "redirect") headers.set("location", "https://other.example.test");
      if (failure === "login") return Response.redirect(there + "/login");
      return new Response("private diagnostic", { status: failure === "refusal" ? 503 : 200, headers });
    })).rejects.toThrow("Runner submission outcome unknown");
  }
  expect(count).toBe(5);
});

test("misdirected requests and browser credentials cannot reach an owner binding", async () => {
  let bindings = 0, downloads = 0;
  const env = { ...await environment(), RUNNER_LINK_PRIVATE: { async fetch() { bindings++; return Response.json({}); } } };
  const headers = { "x-runner-request": crypto.randomUUID(), "x-runner-pair": env.RUNNER_LINK_PIN,
    "x-runner-operation": "POST /v1/runner-owner/task", authorization: "Bearer browser", cookie: "browser" };
  for (const patch of [{}, { "x-runner-pair": "other" }, { "x-runner-operation": "POST " + task + "/verify" },
    { "x-runner-operation": "POST /v1/runner-owner/other" }]) {
    const res = await receiveCustomerRunner(new Request(here + "/v1/runner-link", {
      method: "POST", headers: { ...headers, ...patch }, body: "{}",
    }), env, async () => { downloads++; return Response.json({}); });
    expect([403, 404]).toContain(res.status);
    expect(await res.text()).toBe("");
  }
  expect([bindings, downloads]).toEqual([0, 0]);
});
