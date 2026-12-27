// Synthetic destinations and transport stubs; this suite performs no network I/O.
import { expect, test } from "bun:test";
import { createNodeGitHttpsProbe } from "../../../../providers/git/https-probe-node.ts";
import { createCloudflareWorkerGitHttpsProbe } from "../../../../providers/git/https-probe-worker.ts";

const url = new URL("https://git.example.test/repo.git/info/refs?service=git-upload-pack");
const signal = new AbortController().signal;

test("Node Git HTTPS probe validates every DNS answer and passes only a pinned public IP to transport", async () => {
  const seen: unknown[] = [];
  const probe = createNodeGitHttpsProbe({
    resolve: async (host) => {
      expect(host).toBe("git.example.test");
      return [{address: "93.184.216.34",family:4}, {address:"2606:4700:4700::1111",family:6}];
    },
    requestPinned: async (input) => {
      seen.push(input);
      return 200;
    },
  });
  expect(await probe({url, authorization:"Basic SYNTHETIC", signal})).toBe(200);
  expect(seen).toMatchObject([{url, authorization:"Basic SYNTHETIC", address:"93.184.216.34", family:4}]);
});

test.each(["10.0.0.1", "127.0.0.1", "::1", "192.0.2.1", "64:ff9b::a9fe:a9fe", "not-an-ip"])(
  "Node Git HTTPS probe refuses unsafe DNS answer %s before transport",
  async (answer) => {
    let called = false;
    const probe = createNodeGitHttpsProbe({
      resolve: async () => [{address:"93.184.216.34",family:4},{address:answer,family:4}],
      requestPinned: async () => {called = true; return 200;},
    });
    await expect(probe({url, authorization:"Basic SYNTHETIC", signal})).rejects.toThrow();
    expect(called).toBe(false);
  },
);

test("Cloudflare Git HTTPS probe sends token only to exact URL without following redirects", async () => {
  const calls: {url:string; init:RequestInit|undefined}[] = [];
  const probe = createCloudflareWorkerGitHttpsProbe(async (input, init) => {
    calls.push({url:String(input), init});
    const response = new Response("", {status:200});
    Object.defineProperty(response,"url",{value:url.href});
    return response;
  });
  expect(await probe({url, authorization:"Basic SYNTHETIC", signal})).toBe(200);
  expect(calls).toMatchObject([{url:url.href,init:{redirect:"manual",method:"GET",headers:{authorization:"Basic SYNTHETIC"},signal}}]);
});

test("Cloudflare Git HTTPS probe refuses redirect response and does not fetch a second URL", async () => {
  let calls = 0;
  const probe = createCloudflareWorkerGitHttpsProbe(async () => {
    calls++;
    const response = new Response("", {status:302,headers:{location:"https://other.example.test/steal"}});
    Object.defineProperty(response,"url",{value:url.href});
    return response;
  });
  await expect(probe({url, authorization:"Basic SYNTHETIC", signal})).rejects.toThrow("redirect refused");
  expect(calls).toBe(1);
});
