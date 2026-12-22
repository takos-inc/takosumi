import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Miniflare } from "miniflare";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const wrangler = Bun.TOML.parse(
  readFileSync(resolve(ROOT, "deploy/platform/wrangler.toml"), "utf8"),
) as {
  readonly compatibility_date: string;
  readonly compatibility_flags: readonly string[];
};

const WORKER_RUNTIME_ROOTS = [
  "worker/src",
  "providers",
  "core",
  "accounts/service/src",
] as const;

function collectTypeScriptFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTypeScriptFiles(abs, out);
    } else if (entry.isFile() && /\.(?:ts|mts|js|mjs)$/u.test(entry.name)) {
      out.push(abs);
    }
  }
}

test("Worker-runtime sources never use redirect: 'error' (unsupported by Cloudflare Workers / workerd)", () => {
  const files: string[] = [];
  for (const rel of WORKER_RUNTIME_ROOTS) {
    collectTypeScriptFiles(resolve(ROOT, rel), files);
  }
  expect(files.length).toBeGreaterThan(50);
  const offenders: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    if (/\bredirect\s*:\s*["']error["']/u.test(src)) {
      offenders.push(relative(ROOT, file));
    }
  }
  expect(offenders).toEqual([]);
});

const active = new Set<Miniflare>();

afterEach(async () => {
  const runtimes = [...active];
  active.clear();
  await Promise.all(runtimes.map((runtime) => runtime.dispose().catch(() => {})));
});

test("real workerd runs remote runner verify/approval and Cloudflare container qualification/driver using redirect: 'manual' and rejects 3xx fail-closed", async () => {
  const entry = `
    import { enrolledRemoteConnection, remoteConnectionLauncher } from ${JSON.stringify(resolve(ROOT, "worker/src/remote_connection_runner.ts"))};
    import { remoteRunnerApproval } from ${JSON.stringify(resolve(ROOT, "worker/src/remote_runner_approval.ts"))};
    import { verifyCloudflareContainerLaunchToken } from ${JSON.stringify(resolve(ROOT, "providers/cloudflare/container-launch.ts"))};
    import { createCloudflareContainerDriver } from ${JSON.stringify(resolve(ROOT, "worker/src/cloudflare_container_driver.ts"))};

    const profileId = "oci-" + "a".repeat(64);
    const imageDigest = "sha256:" + "b".repeat(64);
    const accountId = "0123456789abcdef0123456789abcdef";
    const invocationDigest = "sha256:" + "c".repeat(64);
    const origin = "https://runner.customer.example";

    export default {
      async fetch(request) {
        const scenario = new URL(request.url).pathname;
        const redirectsSeen = [];

        if (scenario === "/verify-ok" || scenario === "/verify-302") {
          const { launchVerifier } = enrolledRemoteConnection({}, {
            origin,
            profileId,
            imageDigest,
            contextForRun: async () => { throw new Error("unused"); },
            client: {
              async fetch(req) {
                redirectsSeen.push(req.redirect);
                if (scenario === "/verify-302") {
                  return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
                }
                const { nonce } = await req.json();
                return Response.json({
                  capability: "runner.oci.launch",
                  profileId,
                  imageDigest,
                  nonce,
                });
              },
            },
          });
          const verified = await launchVerifier.verify();
          return Response.json({ verified, redirectsSeen });
        }

        if (scenario === "/approval-ok" || scenario === "/approval-302") {
          const authorize = remoteRunnerApproval({
            origin,
            client: {
              async fetch(req) {
                redirectsSeen.push(req.redirect);
                if (scenario === "/approval-302") {
                  return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
                }
                const { nonce } = await req.json();
                const digestHex = new URL(req.url).pathname.split("/")[3];
                return Response.json({
                  nonce,
                  invocationDigest: "sha256:" + digestHex,
                  executionApproved: true,
                  spendingApproved: true,
                  approvalId: "appr_workerd_1",
                  expiresAt: Date.now() + 60_000,
                });
              },
            },
          });
          const invocation = {
            connectionId: "conn_1",
            ownerAccountId: "acct_1",
            workspaceId: "ws_1",
            executorId: "custom.docker",
            imageDigest,
            capsuleId: "cap_1",
            planRunId: "plan_1",
            requestedBy: "acct_1",
            runId: "plan_1",
            phase: "plan",
            profileId,
            connectionRevision: "sha256:" + "d".repeat(64),
          };
          const control = { runLease: { runId: "plan_1", leaseToken: "lease_1" } };
          try {
            const approved = await authorize(invocation, control);
            return Response.json({ ok: true, approvalId: approved.approvalId, redirectsSeen });
          } catch (error) {
            return Response.json({ ok: false, message: String(error?.message ?? error), redirectsSeen });
          }
        }

        if (scenario === "/open-302") {
          const launch = remoteConnectionLauncher({}, {
            origin,
            profileId,
            contextForRun: async () => ({}),
            client: {
              async fetch(req) {
                redirectsSeen.push(req.redirect);
                return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
              },
            },
          });
          const invocation = {
            connectionId: "conn_1",
            ownerAccountId: "acct_1",
            workspaceId: "ws_1",
            executorId: "custom.docker",
            imageDigest,
            capsuleId: "cap_1",
            planRunId: "plan_1",
            requestedBy: "acct_1",
            runId: "plan_1",
            phase: "plan",
            profileId,
            connectionRevision: "sha256:" + "d".repeat(64),
          };
          const control = {
            runLease: { runId: "plan_1", leaseToken: "lease_1" },
            approvalExpiresAt: Date.now() + 60_000,
            checkClaim: async () => {},
          };
          const approval = {
            executionApproved: true,
            spendingApproved: true,
            approvalId: "appr_workerd_open_1",
            expiresAt: Date.now() + 60_000,
          };
          try {
            await launch(invocation, control, async () => "ok", approval);
            return Response.json({ ok: true, redirectsSeen });
          } catch (error) {
            return Response.json({ ok: false, message: String(error?.message ?? error), redirectsSeen });
          }
        }

        if (scenario === "/cf-qualify-302") {
          const result = await verifyCloudflareContainerLaunchToken({
            token: "cf_workerd_test_token_0123456789",
            accountId,
            fetch: async (_input, init) => {
              redirectsSeen.push(init?.redirect ?? null);
              return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
            },
          });
          return Response.json({ result, redirectsSeen });
        }

        if (scenario === "/cf-driver-inspect-retire") {
          const driver = createCloudflareContainerDriver({
            accountId,
            applicationId: "takosumi-runner",
            profileId,
            imageDigest,
            relayOrigin: "https://relay.customer.example",
            imagePolicy: {
              standardExecutorId: "cf.containers",
              standardImageDigest: imageDigest,
              label: "Cloudflare Containers",
              verify: async () => ({ imageDigest, trusted: true, compatible: true }),
            },
            contextForRun: async () => { throw new Error("unused"); },
            resolveCredentials: async () => { throw new Error("unused"); },
            apiFetch: async (_input, init) => {
              redirectsSeen.push(init?.redirect ?? null);
              if (init?.method === "DELETE") {
                return new Response(null, { status: 204 });
              }
              return Response.json({ success: true, result: [] });
            },
          });
          const found = await driver.inspectInstance({
            token: "cf_workerd_test_token_0123456789",
            invocationDigest,
            runId: "plan_1",
          });
          const retired = await driver.retireInstance({
            token: "cf_workerd_test_token_0123456789",
            instanceId: "cfinst_1",
            invocationDigest,
          });
          return Response.json({ found, retired, redirectsSeen });
        }

        return new Response("not found", { status: 404 });
      },
    };
  `;

  const bundle = await Bun.build({
    entrypoints: ["/workerd-redirect-probe.ts"],
    files: { "/workerd-redirect-probe.ts": entry },
    target: "browser",
    format: "esm",
    external: ["cloudflare:workers"],
  });
  // Fallback via temp file if Bun.build virtual files require an entrypoint path
  let contents: string;
  if (bundle.success && bundle.outputs.length > 0) {
    contents = await bundle.outputs[0]!.text();
  } else {
    throw new AggregateError(bundle.logs, "Failed to bundle workerd redirect probe");
  }

  const runtime = await isolatedWorkerRuntime({
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: [...wrangler.compatibility_flags],
    modules: [{ type: "ESModule", path: "redirect-probe.mjs", contents }],
  });
  active.add(runtime);

  const verifyOk = await (await runtime.dispatchFetch("https://fixture.test/verify-ok")).json();
  expect(verifyOk).toEqual({ verified: true, redirectsSeen: ["manual"] });

  const verify302 = await (await runtime.dispatchFetch("https://fixture.test/verify-302")).json();
  expect(verify302).toEqual({ verified: false, redirectsSeen: ["manual"] });

  const approvalOk = await (await runtime.dispatchFetch("https://fixture.test/approval-ok")).json();
  expect(approvalOk).toEqual({ ok: true, approvalId: "appr_workerd_1", redirectsSeen: ["manual"] });

  const approval302 = await (await runtime.dispatchFetch("https://fixture.test/approval-302")).json();
  expect(approval302).toMatchObject({ ok: false, redirectsSeen: ["manual"] });

  const open302 = await (await runtime.dispatchFetch("https://fixture.test/open-302")).json();
  expect(open302).toEqual({
    ok: false,
    message: "Private Runner task unavailable",
    redirectsSeen: ["manual"],
  });

  const cfQualify302 = await (await runtime.dispatchFetch("https://fixture.test/cf-qualify-302")).json();
  expect(cfQualify302).toEqual({
    result: { ok: false, reason: "probe_unavailable" },
    redirectsSeen: ["manual"],
  });

  const cfDriver = await (await runtime.dispatchFetch("https://fixture.test/cf-driver-inspect-retire")).json();
  expect(cfDriver).toEqual({
    found: null,
    retired: true,
    redirectsSeen: ["manual", "manual"],
  });
}, 30_000);
