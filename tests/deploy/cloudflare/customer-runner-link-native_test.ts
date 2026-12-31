import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { resolve } from "node:path";
import { type Miniflare, Response as WorkerResponse } from "miniflare";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";
import { runnerLinkPin } from "../../../deploy/cloudflare/customer-runner-link.ts";

const controlAccount = "a".repeat(32);
const customerAccount = "b".repeat(32);
const linkId = "c".repeat(32);
const taskId = "d".repeat(64);
const controlOrigin = "https://runner-control.example.test";
const customerOrigin = "https://runner-customer.example.test";
const access = {
  control: { issuer: "https://control-native.cloudflareaccess.com", audience: "1".repeat(64),
    clientId: "3".repeat(32) + ".access" },
  customer: { issuer: "https://customer-native.cloudflareaccess.com", audience: "2".repeat(64),
    clientId: "4".repeat(32) + ".access" },
};
const secret = { control: "5".repeat(64), customer: "6".repeat(64) };
const privatePath = `/v1/tasks/${taskId}`;

function localKey() {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = crypto.randomUUID();
  const jwk = pair.publicKey.export({ format: "jwk" });
  return {
    jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", e: jwk.e, n: jwk.n },
    assertion(issuer: string, audience: string, clientId: string) {
      const now = Math.floor(Date.now() / 1000);
      const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const data = `${encoded({ alg: "RS256", typ: "JWT", kid })}.${encoded({
        type: "app", iss: issuer, aud: [audience], common_name: clientId, sub: "",
        iat: now, nbf: now, exp: now + 90,
      })}`;
      return `${data}.${sign("RSA-SHA256", Buffer.from(data), pair.privateKey).toString("base64url")}`;
    },
  };
}

async function entryBundle(): Promise<string> {
  const output = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../../deploy/cloudflare/customer-runner-link-entry.ts")],
    target: "browser", format: "esm", external: ["cloudflare:workers"], write: false,
  });
  expect(output.success, output.logs.map(String).join("\n")).toBe(true);
  if (output.outputs.length !== 1) throw new Error("Runner Link entry bundle missing");
  return output.outputs[0]!.text();
}

test("native Runner Link binding carries signed verify and streamed artifacts without retrying a lost reply", async () => {
  const controlConfig = JSON.stringify({ local: "control", accountId: controlAccount,
    peerAccountId: customerAccount, origin: controlOrigin, peerOrigin: customerOrigin,
    linkId, access: access.control, peerAccess: access.customer });
  const customerConfig = JSON.stringify({ local: "customer", accountId: customerAccount,
    peerAccountId: controlAccount, origin: customerOrigin, peerOrigin: controlOrigin,
    linkId, access: access.customer, peerAccess: access.control });
  const pin = await runnerLinkPin(controlConfig, customerConfig);
  const keys = { control: localKey(), customer: localKey() };
  const entry = await entryBundle();
  const edgeCalls: string[] = [];
  const certReads: string[] = [];
  let loseReply = false;
  let runtime: Miniflare | undefined;
  const caller = `
    export default { async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (path === "/verify" || path === "/lost")
        return env.LINK.fetch("https://customer-runner.internal${privatePath}/verify", {
          method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (path === "/submit") {
        try {
          return await env.LINK.fetch("https://customer-runner.internal${privatePath}/relay/runs/run_1", {
            method: "POST", headers: { "content-type": "application/json",
              "x-takosumi-provider-lock-restore-digest": "sha256:" + "a".repeat(64) }, body: "{}" });
        } catch {
          return Response.json({ outcome: "unconfirmed" }, { status: 502 });
        }
      }
      if (path === "/download")
        return env.LINK.fetch("https://customer-runner.internal${privatePath}/relay/runs/run_1/artifacts/tfstate");
      if (path === "/upload")
        return env.LINK.fetch(new Request("https://customer-runner.internal${privatePath}/relay/runs/run_1/artifacts/tfstate", {
          method: "PUT", headers: { "content-type": "application/octet-stream" }, body: request.body,
          duplex: "half" }));
      if (path === "/owner")
        return env.OWNER_LINK.fetch("https://customer-runner-owner.internal/v1/runner-owner/profile", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: "native" }) });
      return new Response(null, { status: 404 });
    } };
  `;
  const privateWorker = `
    export default { async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/tasks/")) {
        if (request.headers.has("cf-access-client-secret") || request.headers.has("cf-access-jwt-assertion") ||
          request.headers.has("cf-access-client-id")) return new Response(null, { status: 403 });
        if (path.endsWith("/verify")) return Response.json({ verified: true });
        if (path.endsWith("/relay/runs/run_1") && request.method === "POST") {
          if (request.headers.get("x-takosumi-provider-lock-restore-digest") !== "sha256:" + "a".repeat(64))
            return new Response(null, { status: 400 });
          await request.json();
          return Response.json({ providerExecutionFailure: { kind: "provider_execution_failed" } }, { status: 409 });
        }
        if (path.endsWith("/artifacts/tfstate") && request.method === "GET") {
          const stream = new ReadableStream({ start(controller) {
            controller.enqueue(new Uint8Array([1, 2])); controller.enqueue(new Uint8Array([3, 4])); controller.close();
          } });
          return new Response(stream, { headers: { "content-type": "application/octet-stream" } });
        }
        if (path.endsWith("/artifacts/tfstate") && request.method === "PUT") {
          const bytes = new Uint8Array(await request.arrayBuffer());
          return Response.json({ length: bytes.length, checksum: bytes.reduce((a, b) => a + b, 0) });
        }
      }
      if (path === "/v1/runner-owner/profile") return Response.json({ nonce: (await request.json()).nonce,
        accountId: "${customerAccount}", launchAuthority: "private-container-host-v1" });
      return new Response(null, { status: 404 });
    } };
  `;
  const outbound = (from: "control" | "customer") => async (request: Request) => {
    const url = new URL(request.url);
    const certOwner = url.origin === access.control.issuer ? "control"
      : url.origin === access.customer.issuer ? "customer" : undefined;
    if (certOwner && url.pathname === "/cdn-cgi/access/certs") {
      certReads.push(certOwner);
      return WorkerResponse.json({ keys: [keys[certOwner].jwk] });
    }
    const to = url.origin === controlOrigin ? "control" : url.origin === customerOrigin ? "customer" : undefined;
    if (!to || !runtime || url.pathname !== "/v1/runner-link")
      throw new Error("Runner Link fixture forbids external egress");
    edgeCalls.push(`${from}->${to} ${request.headers.get("x-runner-operation")}`);
    expect(to).not.toBe(from);
    expect(request.headers.get("cf-access-client-id")).toBe(access[to].clientId);
    expect(request.headers.get("cf-access-client-secret")).toBe(secret[from]);
    const headers = new Headers(request.headers);
    headers.delete("host"); // Miniflare's local proxy supplies the target Host itself.
    headers.set("cf-access-jwt-assertion", keys[to].assertion(access[to].issuer,
      access[to].audience, access[to].clientId));
    const receiver = await runtime.getWorker(`${to}-link`);
    const reply = await receiver.fetch(new Request(`${url.origin}/v1/runner-link`, {
      method: "POST", headers, body: request.body, ...(request.body ? { duplex: "half" as const } : {}),
    }));
    if (loseReply) {
      loseReply = false;
      await reply.arrayBuffer();
      return new WorkerResponse(null, { status: 502 });
    }
    return reply;
  };
  try {
    runtime = await isolatedWorkerRuntime({ cf: false, host: "127.0.0.1", port: 0,
      workers: [
        { name: "control-link", compatibilityDate: "2026-07-17", modules: [{ type: "ESModule", path: "control-link.mjs", contents: entry }],
          bindings: { RUNNER_LINK_CONFIG: controlConfig, RUNNER_LINK_PIN: pin, RUNNER_LINK_SECRET: secret.control },
          serviceBindings: { RUNNER_LINK_PRIVATE: "control-private" }, outboundService: outbound("control") },
        { name: "customer-link", compatibilityDate: "2026-07-17", modules: [{ type: "ESModule", path: "customer-link.mjs", contents: entry }],
          bindings: { RUNNER_LINK_CONFIG: customerConfig, RUNNER_LINK_PIN: pin, RUNNER_LINK_SECRET: secret.customer },
          serviceBindings: { RUNNER_LINK_PRIVATE: "customer-private" }, outboundService: outbound("customer") },
        { name: "control-private", compatibilityDate: "2026-07-17", modules: [{ type: "ESModule", path: "control-private.mjs", contents: privateWorker }],
          outboundService: () => { throw new Error("private control egress forbidden"); } },
        { name: "customer-private", compatibilityDate: "2026-07-17", modules: [{ type: "ESModule", path: "customer-private.mjs", contents: privateWorker }],
          outboundService: () => { throw new Error("private customer egress forbidden"); } },
        { name: "caller", compatibilityDate: "2026-07-17", modules: [{ type: "ESModule", path: "caller.mjs", contents: caller }],
          serviceBindings: { LINK: { name: "control-link", entrypoint: "RunnerLinkSender" },
            OWNER_LINK: { name: "customer-link", entrypoint: "RunnerLinkSender" } },
          outboundService: () => { throw new Error("caller egress forbidden"); } },
      ],
    });
    const client = await runtime.getWorker("caller");
    const verify = await client.fetch("https://fixture.test/verify");
    expect(verify.status).toBe(200);
    expect(await verify.json()).toEqual({ verified: true });
    const download = await client.fetch("https://fixture.test/download");
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const upload = await client.fetch("https://fixture.test/upload", {
      method: "PUT", body: new Uint8Array([9, 8, 7, 6]),
    });
    expect(upload.status).toBe(200);
    expect(await upload.json()).toEqual({ length: 4, checksum: 30 });
    const owner = await client.fetch("https://fixture.test/owner");
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({ nonce: "native", accountId: customerAccount,
      launchAuthority: "private-container-host-v1" });
    expect(new Set(certReads)).toEqual(new Set(["control", "customer"]));
    const receiver = await runtime.getWorker("customer-link");
    const callsBeforeNoAuth = edgeCalls.length;
    const noAuth = await receiver.fetch(new Request(`${customerOrigin}/v1/runner-link`, {
      method: "POST", headers: { "x-runner-operation": `POST ${privatePath}/verify`,
        "x-runner-request": "12345678-1234-4123-8123-123456789abc",
        "x-runner-pair": pin },
    }));
    expect(noAuth.status).toBe(403);
    expect(edgeCalls.length).toBe(callsBeforeNoAuth);
    const partial = await client.fetch("https://fixture.test/submit");
    expect(partial.status).toBe(409);
    expect(await partial.json()).toEqual({ providerExecutionFailure: { kind: "provider_execution_failed" } });
    const attempted = edgeCalls.length;
    loseReply = true;
    const unknown = await client.fetch("https://fixture.test/submit");
    expect(unknown.status).toBe(502);
    expect(await unknown.json()).toEqual({ outcome: "unconfirmed" });
    expect(edgeCalls.length).toBe(attempted + 1);
    const before = edgeCalls.length;
    loseReply = true;
    const lost = await client.fetch("https://fixture.test/lost");
    expect(lost.status).toBe(503);
    expect(edgeCalls.length).toBe(before + 1);
    expect(edgeCalls.filter(call => call.endsWith(`POST ${privatePath}/verify`)).length).toBe(2);
  } finally {
    await runtime?.dispose();
  }
}, 30_000);
