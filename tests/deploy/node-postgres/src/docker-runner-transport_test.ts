import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerRunnerTransport } from "../../../../deploy/node-postgres/src/docker-runner-transport.ts";

const id = "a".repeat(64);
const transport = dockerRunnerTransport(id);

async function fakeDocker(script: string, exercise: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "docker-transport-"));
  const previous = process.env.PATH;
  try {
    const docker = join(dir, "docker");
    await writeFile(docker, `#!/bin/sh
echo called >> "${dir}/calls"
printf '%s\\n' "$@" > "${dir}/args"
${script}`);
    await chmod(docker, 0o700);
    process.env.PATH = dir;
    await exercise(dir);
  } finally {
    process.env.PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test("accepts only an exact Docker ID and private runner paths", async () => {
  for (const value of ["", "--help", id.toUpperCase(), id.slice(1), id + "\n"]) {
    expect(() => dockerRunnerTransport(value)).toThrow("Invalid Docker Runner ID");
  }
  await fakeDocker("exit 1", async (dir) => {
    for (const path of ["//other/healthz", "/healthz?token=value", "/other"]) {
      await expect(transport.fetch(new Request("https://runner" + path))).rejects.toThrow("transport failed");
    }
    await expect(readFile(join(dir, "calls"))).rejects.toThrow();
  });
});

test("guest relay uses loopback and filtered headers, preserves binary data and keeps secrets off argv", async () => {
  const prelude = `globalThis.fetch = async (url, init) => {
    if (url !== "http://127.0.0.1:8080/runs/example" || init.method !== "PUT" ||
        init.redirect !== "error" || init.headers["x-takosumi-mutation-reservation"] !== "private-token" ||
        init.headers["content-type"] !== "application/octet-stream" ||
        Object.keys(init.headers).length !== 2) throw Error();
    return new Response(init.body, { status: 409, headers: {
      "content-type": "application/octet-stream", "set-cookie": "discard",
      "x-takosumi-runner-mutation-indeterminate": "1",
    } });
  };\n`;
  await fakeDocker(`exec "${process.execPath}" --no-env-file -e '${prelude}'"$9"`, async (dir) => {
    const data = new Uint8Array(150_000).fill(255);
    data.set([0, 10, 13]);
    const response = await transport.fetch(new Request("https://example.invalid/runs/example", {
      method: "PUT", body: data, headers: {
        "content-type": "application/octet-stream", authorization: "private-auth",
        "x-takosumi-mutation-reservation": "private-token", cookie: "private-cookie",
      },
    }));
    expect(response.status).toBe(409);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-takosumi-runner-mutation-indeterminate")).toBe("1");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(data);
    const args = await readFile(join(dir, "args"), "utf8");
    expect(args.split("\n").slice(0, 8)).toEqual([
      "--host", "unix:///var/run/docker.sock", "exec", "-i", id, "bun", "--no-env-file", "-e",
    ]);
    expect(args).not.toMatch(/private-(token|auth|cookie)|example.invalid/);
  });
});

test("truncation fails closed without retries or diagnostics", async () => {
  await fakeDocker(`printf '{"status":200,"size":6,"type":null,"indeterminate":null}\\nabc'
echo private-error >&2`, async (dir) => {
    await expect(transport.fetch(new Request("https://runner/healthz"))).rejects.toThrow(/^Docker Runner transport failed$/);
    expect(await readFile(join(dir, "calls"), "utf8")).toBe("called\n");
  });
});

test("aborting a request terminates a hung Docker CLI", async () => {
  await fakeDocker("exec /bin/sleep 60", async (dir) => {
    const abort = new AbortController();
    const pending = transport.fetch(new Request("https://runner/healthz", { signal: abort.signal }));
    try {
      for (let i = 0; i < 100 && !await Bun.file(join(dir, "calls")).exists(); i++) await Bun.sleep(5);
      expect(await Bun.file(join(dir, "calls")).exists()).toBe(true);
    } finally {
      abort.abort();
      await expect(pending).rejects.toThrow("aborted");
    }
  });
});

test("oversized bodies and aborted pending input never reach Docker", async () => {
  await fakeDocker("exit 1", async (dir) => {
    const chunk = new Uint8Array(1024 * 1024);
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(chunk); },
      cancel() { cancelled = true; },
    });
    await expect(transport.fetch(new Request("https://runner/runs/example", {
      method: "POST", body,
    }))).rejects.toThrow("transport failed");
    expect(cancelled).toBe(true);
    const abort = new AbortController();
    const pending = transport.fetch(new Request("https://runner/runs/example", {
      method: "POST", body: new ReadableStream(), signal: abort.signal,
    }));
    abort.abort();
    await expect(pending).rejects.toThrow("aborted");
    await expect(readFile(join(dir, "calls"))).rejects.toThrow();
  });
});

test("redirects and oversized response declarations fail closed", async () => {
  for (const [status, size] of [[302, 0], [200, 52_428_801]]) {
    await fakeDocker(`printf '{"status":${status},"size":${size},"type":null,"indeterminate":null}\\n'`, async () => {
      await expect(transport.fetch(new Request("https://runner/healthz"))).rejects.toThrow("transport failed");
    });
  }
});
