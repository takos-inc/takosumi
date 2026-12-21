import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRunnerHttpsServer } from "../../../../deploy/node-postgres/src/runner-https.ts";

// Exercise Node's native TLS stack even when the suite is driven by Bun.
if (process.versions.bun) {
  const { test } = await import("bun:test");
  test("Runner HTTPS enforces peer identity and bounds the private relay", async () => {
    const built = await Bun.build({
      entrypoints: [fileURLToPath(import.meta.url)], target: "node", format: "esm",
      external: ["bun:test"],
    });
    assert(built.success && built.outputs.length === 1);
    execFileSync("node", ["--input-type=module"], {
      input: await built.outputs[0]!.text(), timeout: 15_000, stdio: ["pipe", "ignore", "inherit"],
    });
  }, 20_000);
} else {
  const dir = mkdtempSync(join(tmpdir(), "runner-tls-"));
  try {
    await exercise(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function exercise(dir: string) {
  function identity(name: string) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-nodes", "-days", "1", "-subj", "/CN=" + name, "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", name + ".key", "-out", name + ".crt"], { cwd: dir, stdio: "ignore" });
    return { key: readFileSync(join(dir, name + ".key"), "utf8"), cert: readFileSync(join(dir, name + ".crt"), "utf8") };
  }
  const endpoint = identity("server");
  const client = identity("client");
  const other = identity("other");
  const pin = new X509Certificate(client.cert).fingerprint256.replaceAll(":", "").toLowerCase();
  const origin = "https://runner.invalid:8443";
  const root = "/v1/tasks/" + "a".repeat(64);
  const path = root + "/relay/runs/example";
  const marker = "x-takosumi-runner-mutation-indeterminate";
  const calls: Request[] = [];
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const options = {
    ...endpoint, origin, ca: client.cert + other.cert, clientCertificateSha256: pin,
    async handle(req: Request) {
      calls.push(req);
      if (req.url.endsWith("/redirect")) return Response.redirect("https://private.invalid");
      if (req.url.endsWith("/error")) throw new Error("private diagnostic");
      if (req.url.endsWith("/large")) {
        const chunk = new Uint8Array(1024 * 1024);
        return new Response(new ReadableStream({ pull(controller) { controller.enqueue(chunk); } }));
      }
      if (req.url.endsWith("/wait")) {
        req.signal.addEventListener("abort", () => aborted.resolve());
        entered.resolve();
        await aborted.promise;
      }
      return new Response(await req.arrayBuffer(), {
        status: 409, headers: { "content-type": "application/octet-stream", [marker]: "1",
          "set-cookie": "private", "x-private": "private" },
      });
    },
  };
  for (const invalid of [origin + "/", "http://runner.invalid", origin + "?x", "https://user@runner.invalid"]) {
    assert.throws(() => createRunnerHttpsServer({ ...options, origin: invalid }));
  }
  assert.throws(() => createRunnerHttpsServer({ ...options, clientCertificateSha256: pin.toUpperCase() }));
  const server = createRunnerHttpsServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const port = address.port;
  const data = Buffer.from([0, 255, 10, 1]);
  function send(target = path, method = "GET", credentials: Partial<typeof client> = client,
    headers: Record<string, string> = {}, signal?: AbortSignal) {
    return new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, path: target, method, ca: endpoint.cert, ...credentials,
        servername: "", agent: false, signal, headers: {
          host: new URL(origin).host, "x-forwarded-client-cert": pin, authorization: "private", ...headers,
        },
      }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (part) => parts.push(part));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
      });
      req.on("error", reject);
      if (headers["transfer-encoding"] === "chunked") {
        const chunk = Buffer.alloc(1024 * 1024);
        for (let i = 0; i < 50; i++) req.write(chunk);
      }
      req.end(method === "PUT" ? data : undefined);
    });
  }
  try {
    await assert.rejects(send(path, "GET", {}));
    await assert.rejects(send(path, "GET", endpoint));
    assert.equal((await send(path, "GET", other)).status, 403);
    for (const target of [path + "?", path + "#x", root + "/../open", root + "/%2e/open",
      root + "//open", "/v1/tasks/" + "A".repeat(64) + "/open", "/healthz"]) {
      assert.equal((await send(target)).status, 400);
    }
    assert.equal((await send(path, "DELETE")).status, 400);
    assert.equal((await send(path, "GET", client, { host: "wrong.invalid" })).status, 400);
    assert.equal((await send(path, "POST", client, { "content-length": "52428801" })).status, 413);
    assert.equal((await send(path, "PUT", client, { "transfer-encoding": "chunked" })).status, 413);
    assert.equal(calls.length, 0);
    const allowed = { "content-type": "application/octet-stream", "x-takosumi-plan-digest": "digest",
      "x-takosumi-runner-budget-ms": "1500", "x-takosumi-private-run-files-sequence": "2" };
    const result = await send(path, "PUT", client, allowed);
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, data);
    assert.equal(result.headers[marker], "1");
    assert.equal(result.headers["content-type"], allowed["content-type"]);
    assert.equal(result.headers["set-cookie"], undefined);
    assert.equal(result.headers["x-private"], undefined);
    assert.equal(calls[0]!.url, origin + path);
    assert.deepEqual(Object.fromEntries(calls[0]!.headers), allowed);
    for (const suffix of ["redirect", "error", "large"]) {
      const failed = await send(root + "/" + suffix, "POST");
      assert.equal(failed.status, 502);
      assert.equal(failed.headers.location, undefined);
      assert.equal(failed.body.length, 0);
    }
    const controller = new AbortController();
    const pending = send(root + "/wait", "GET", client, {}, controller.signal);
    await entered.promise;
    controller.abort();
    await assert.rejects(pending);
    await aborted.promise;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
