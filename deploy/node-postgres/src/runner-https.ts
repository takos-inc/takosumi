import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { TLSSocket } from "node:tls";

const maxBytes = 50 * 1024 * 1024;
const deadlineMs = 900_000;
const requestHeaders = [
  "content-type",
  "x-takosumi-plan-digest",
  "x-takosumi-runner-budget-ms",
  "x-takosumi-private-run-files-sequence",
];
const indeterminate = "x-takosumi-runner-mutation-indeterminate";
const taskPath = /^\/v1\/tasks\/[a-f0-9]{64}(?:\/[A-Za-z0-9._~-]+)+$/;

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { connection: "close" }).end();
}

// Buffer before forwarding. A truncated upload must never start a task, and a
// truncated reply must never look like a successful mutation.
async function bounded(chunks: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > maxBytes) return null;
    if (chunk.byteLength) parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

async function reply(response: Response, res: ServerResponse, signal: AbortSignal) {
  const marker = response.headers.get(indeterminate);
  if (response.redirected || response.status < 200 || (response.status >= 300 && response.status < 400) ||
      (marker !== null && marker !== "1") || Number(response.headers.get("content-length")) > maxBytes ||
      signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw Error();
  }
  const reader = response.body?.getReader();
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  async function* chunks() {
    if (!reader) return;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const body = await bounded(chunks());
    if (!body || signal.aborted) throw Error();
    const type = response.headers.get("content-type");
    if (type) res.setHeader("content-type", type);
    if (marker) res.setHeader(indeterminate, marker);
    res.statusCode = response.status;
    res.end(body);
  } catch {
    cancel();
    throw Error();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
}

export function createRunnerHttpsServer(input: {
  origin: string;
  cert: string;
  key: string;
  ca: string;
  clientCertificateSha256: string;
  handle: (request: Request) => Promise<Response>;
}): Server {
  const { origin, clientCertificateSha256, handle } = input;
  const url = URL.parse(origin);
  if (!url || url.protocol !== "https:" || url.origin !== origin ||
      !/^[a-f0-9]{64}$/.test(clientCertificateSha256)) {
    throw new Error("Invalid Runner HTTPS configuration");
  }

  const host = url.host;
  async function relay(req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
    const peer = req.socket;
    if (!(peer instanceof TLSSocket) || !peer.authorized ||
        peer.getPeerCertificate()?.fingerprint256?.replaceAll(":", "").toLowerCase() !== clientCertificateSha256) {
      return reject(res, 403);
    }
    const { method, url: path } = req;
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== host ||
        !path || !taskPath.test(path) || new URL(path, origin).pathname !== path ||
        !method || !["GET", "POST", "PUT"].includes(method)) return reject(res, 400);
    if (Number(req.headers["content-length"]) > maxBytes) return reject(res, 413);
    if (method === "GET" && (req.headers["transfer-encoding"] || Number(req.headers["content-length"]))) {
      return reject(res, 400);
    }
    const headers = new Headers();
    for (const name of requestHeaders) {
      const values = req.headersDistinct[name];
      if (values && values.length !== 1) return reject(res, 400);
      if (values) headers.set(name, values[0]!);
    }
    const body = await bounded(req.iterator({ destroyOnReturn: false }));
    if (!body) return reject(res, 413);
    signal.throwIfAborted();
    const request = new Request(origin + path, {
      method, headers, body: method === "GET" ? undefined : body, signal, redirect: "error",
    });
    await reply(await handle(request), res, signal);
  }

  return createServer({
    cert: input.cert, key: input.key, ca: input.ca,
    requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.2",
    handshakeTimeout: 10_000, headersTimeout: 15_000, requestTimeout: 120_000,
    maxHeaderSize: 16 * 1024,
  }, (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      res.destroy();
    }, deadlineMs);
    res.once("close", () => {
      clearTimeout(timer);
      if (!res.writableFinished) controller.abort();
    });
    void relay(req, res, controller.signal).catch(() => {
      if (!res.destroyed && !res.headersSent) reject(res, 502);
    });
  });
}
