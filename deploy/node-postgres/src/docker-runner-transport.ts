import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";

const maxBody = 50 * 1024 * 1024; // Largest default runner artifact (source archive).
const maxMetadata = 16 * 1024;
const timeoutMs = 900_000;
const protocolHeaders = [
  "content-type",
  "x-takosumi-plan-digest",
  "x-takosumi-provider-lock-restore-digest",
  "x-takosumi-preparation-attempt",
  "x-takosumi-preparation-epoch",
  "x-takosumi-mutation-action",
  "x-takosumi-mutation-digest",
  "x-takosumi-mutation-reservation",
  "x-takosumi-runner-budget-ms",
  "x-takosumi-private-run-files-sequence",
];

// Each pipe carries one JSON line followed by raw bytes. Never put request
// metadata or payload in argv. The guest has its own deadline because killing
// a Docker CLI process does not guarantee that an exec process is terminated.
const relay = `
try {
  const input = Buffer.from(await Bun.stdin.arrayBuffer());
  const split = input.indexOf(10);
  const { path, method, headers } = JSON.parse(input.subarray(0, split).toString());
  const response = await fetch("http://127.0.0.1:8080" + path, {
    method, headers, redirect: "error", keepalive: false,
    signal: AbortSignal.timeout(${timeoutMs}),
    body: method === "GET" ? undefined : input.subarray(split + 1),
  });
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > ${maxBody}) throw Error();
      chunks.push(chunk);
    }
  }
  const line = JSON.stringify({
    status: response.status, size,
    type: response.headers.get("content-type"),
    indeterminate: response.headers.get("x-takosumi-runner-mutation-indeterminate"),
  }) + "\\n";
  if (Buffer.byteLength(line) > ${maxMetadata}) throw Error();
  await Bun.write(Bun.stdout, Buffer.concat([Buffer.from(line), ...chunks]));
} catch {
  process.exit(1);
}
`;

async function requestBody(request: Request, signal: AbortSignal) {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    if (Number(request.headers.get("content-length")) > maxBody) throw Error();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) throw Error();
      if (value.byteLength) chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } catch {
    cancel();
    throw Error();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function decodeResponse(frame: Buffer<ArrayBuffer>) {
  const split = frame.indexOf(10);
  if (split < 1 || split >= maxMetadata) throw Error();
  const { status, size, type, indeterminate } = JSON.parse(frame.subarray(0, split).toString());
  const body = frame.subarray(split + 1);
  if (!Number.isInteger(status) || status < 200 || status > 599 ||
      (status >= 300 && status < 400) || body.length !== size || size > maxBody ||
      (type !== null && typeof type !== "string") ||
      (indeterminate !== null && indeterminate !== "1")) throw Error();
  const headers = new Headers();
  if (type) headers.set("content-type", type);
  if (indeterminate) headers.set("x-takosumi-runner-mutation-indeterminate", "1");
  return new Response(size ? body : null, { status, headers });
}

export function dockerRunnerTransport(containerId: string) {
  if (typeof containerId !== "string" || !/^[a-f0-9]{64}$/.test(containerId)) {
    throw new Error("Invalid Docker Runner ID");
  }
  return {
    async fetch(request: Request): Promise<Response> {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutMs);
      const signal = AbortSignal.any([request.signal, deadline.signal]);
      try {
        signal.throwIfAborted();
        const { pathname: path, protocol, search, hash } = new URL(request.url);
        const method = request.method;
        if (!["http:", "https:"].includes(protocol) || search || hash ||
            !["GET", "PUT", "POST"].includes(method) ||
            !(path === "/healthz" || path === "/container/health" || path.startsWith("/runs/"))) {
          throw Error();
        }
        const headers: Record<string, string> = {};
        for (const name of protocolHeaders) {
          const value = request.headers.get(name);
          if (value !== null) headers[name] = value;
        }
        const line = Buffer.from(JSON.stringify({ path, method, headers }) + "\n");
        if (line.length > maxMetadata) throw Error();
        const body = await requestBody(request, signal);
        signal.throwIfAborted();
        const child = spawn("docker", [
          "--host", "unix:///var/run/docker.sock", "exec", "-i", containerId,
          "bun", "--no-env-file", "-e", relay,
        ], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH } });
        const kill = () => { child.kill("SIGKILL"); };
        const closed = new Promise<boolean>((resolve) => {
          child.once("error", () => resolve(false));
          child.once("close", (code) => resolve(code === 0));
        });
        signal.addEventListener("abort", kill, { once: true });
        child.stdin.on("error", kill);
        try {
          child.stdin.write(line);
          child.stdin.end(body);
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of child.stdout) {
            size += chunk.length;
            if (size > maxBody + maxMetadata) throw Error();
            chunks.push(chunk);
          }
          if (!await closed || signal.aborted) throw Error();
          return decodeResponse(Buffer.concat(chunks, size));
        } finally {
          signal.removeEventListener("abort", kill);
          if (child.exitCode === null && child.signalCode === null) kill();
          await closed;
        }
      } catch {
        if (signal.aborted) throw new DOMException("Docker Runner request aborted", "AbortError");
        throw new Error("Docker Runner transport failed");
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
