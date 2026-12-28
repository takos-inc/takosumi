import { EventEmitter } from "node:events";
import type https from "node:https";
import { expect, test } from "bun:test";
import { BlockedHostError } from "takosumi-contract/reference/host-blocklist";
import { createSsrfSafeVaultFetch } from "../../../deploy/node-postgres/src/ssrf-safe-fetch.ts";

test("createSsrfSafeVaultFetch rejects plaintext, internal hosts, and DNS answers containing blocked IPs before dialing", async () => {
  let dialCount = 0;
  const neverDial = (() => {
    dialCount += 1;
    throw new Error("requestImpl must not be called");
  }) as unknown as typeof https.request;

  const ssrfFetch = createSsrfSafeVaultFetch({
    resolveHost: async (host) =>
      host === "rebind.example.test"
        ? ["93.184.216.34", "169.254.169.254"]
        : ["127.0.0.1"],
    requestImpl: neverDial,
  });

  for (const url of [
    "http://git.example.com/o/r.git/info/refs?service=git-upload-pack",
    "https://127.0.0.1/o/r.git",
    "https://169.254.169.254/latest/meta-data/",
    "https://localhost/o/r.git",
    "https://service.internal/o/r.git",
    "https://user:pass@git.example.com/o/r.git",
    "https://rebind.example.test/o/r.git",
    "https://loopback-dns.example.test/o/r.git",
  ]) {
    await expect(ssrfFetch(url), url).rejects.toBeInstanceOf(BlockedHostError);
  }
  expect(dialCount).toBe(0);
});

test("createSsrfSafeVaultFetch pins the validated public IP in the TLS socket lookup callback", async () => {
  let observedServername: string | undefined;
  let resolvedFromLookup: { address: string; family: number } | undefined;
  let resolveCount = 0;

  const stubRequest = ((
    _url: URL,
    options: https.RequestOptions,
    callback: (res: unknown) => void,
  ) => {
    observedServername = options.servername;
    options.lookup?.("git.example.com", { all: false }, (_err, address, family) => {
      resolvedFromLookup = {
        address: typeof address === "string" ? address : "",
        family: family ?? 0,
      };
    });
    const req = new EventEmitter() as EventEmitter & {
      write: () => void;
      end: () => void;
      destroy: () => void;
    };
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
        resume: () => void;
        destroy: () => void;
      };
      res.statusCode = 200;
      res.headers = { "content-type": "text/plain" };
      res.resume = () => {};
      res.destroy = () => {};
      callback(res);
      res.emit("data", Buffer.from("001e# service=git-upload-pack\n"));
      res.emit("end");
    };
    return req;
  }) as unknown as typeof https.request;

  const ssrfFetch = createSsrfSafeVaultFetch({
    resolveHost: async () => {
      resolveCount += 1;
      return ["93.184.216.34"];
    },
    requestImpl: stubRequest,
  });

  const response = await ssrfFetch(
    "https://git.example.com/o/r.git/info/refs?service=git-upload-pack",
    { method: "GET" },
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("git-upload-pack");
  expect(resolveCount).toBe(1);
  expect(observedServername).toBe("git.example.com");
  expect(resolvedFromLookup).toEqual({ address: "93.184.216.34", family: 4 });
});
