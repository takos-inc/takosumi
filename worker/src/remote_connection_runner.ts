import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { connectionContainerLauncher } from "./connection_container_runner.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import type { ContainerHostContext } from "./connection_run_relay.ts";

type RemoteHost = {
  readonly origin: string;
  /** Dedicated, operator-provisioned mTLS binding. Never use global fetch. */
  readonly client: { fetch(request: Request): Promise<Response> };
  readonly contextForRun: (runId: string) => Promise<ContainerHostContext>;
  readonly profileId: string;
};

function unavailable(): never {
  throw new Error("Private Runner task unavailable");
}

/** Use this pair together so the approval check and launch share one private endpoint. */
export function enrolledRemoteConnection(env: CloudflareWorkerEnv, host: RemoteHost & { readonly imageDigest: string }) {
  const { origin, client, profileId, imageDigest } = host;
  const withIsolatedRunner = remoteConnectionLauncher(env, host);
  if (!/^sha256:[a-f0-9]{64}$/.test(imageDigest)) unavailable();
  const launchVerifier = Object.freeze({
    profileId, imageDigest,
    async verify() {
      const nonce = crypto.randomUUID();
      const signal = AbortSignal.timeout(5000);
      const response = await client.fetch(new Request(origin + "/v1/tasks/" + profileId.slice(4) + "/verify", {
        method: "POST", redirect: "manual", signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ imageDigest, nonce }),
      }));
      if (response.status !== 200 || response.redirected || response.type === "opaqueredirect" ||
          response.headers.get("content-type") !== "application/json") {
        await response.body?.cancel().catch(() => {});
        return false;
      }
      const proof = JSON.parse(new TextDecoder().decode(
        await readBoundedResponseBytes(response, "runner_response", 1024, signal),
      ));
      return proof?.capability === "runner.oci.launch" && proof.profileId === profileId &&
        proof.imageDigest === imageDigest && proof.nonce === nonce && !signal.aborted;
    },
  });
  return { withIsolatedRunner, launchVerifier };
}

export function remoteConnectionLauncher(env: CloudflareWorkerEnv, host: RemoteHost) {
  const { origin, client, profileId } = host;
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || !client?.fetch ||
    !/^oci-[a-f0-9]{64}$/.test(profileId)) unavailable();
  return connectionContainerLauncher(env, {
    contextForRun: id => host.contextForRun(id),
    async withTask(input, control, approval, use) {
      if (input.profileId !== profileId || input.computeProvider === "operator" ||
          !approval.executionApproved || !approval.spendingApproved) unavailable();
      const digest = await stableJsonDigest(input);
      const root = origin + "/v1/tasks/" + digest.slice(7);
      const expiresAt = Math.floor(Math.min(approval.expiresAt, control.deadlineAt ?? Infinity, Date.now() + 900_000));
      const payload = JSON.stringify({
        profileId, imageDigest: input.imageDigest, runId: input.runId,
        planRunId: input.planRunId, phase: input.phase, expiresAt,
        approvalDigest: await stableJsonDigest(approval.approvalId),
      });
      await control.checkClaim();
      const ms = Math.min(60_000, Math.floor(expiresAt - Date.now()));
      if (ms <= 0) unavailable();
      const timeout = AbortSignal.timeout(ms);
      const signal = control.signal ? AbortSignal.any([timeout, control.signal]) : timeout;
      const opened = await client.fetch(new Request(root + "/open", {
        method: "POST", redirect: "manual", signal, body: payload,
        headers: { "content-type": "application/json" },
      }));
      if (opened.status !== 201 || opened.redirected || opened.type === "opaqueredirect" ||
          opened.headers.get("content-type") !== "application/json") {
        await opened.body?.cancel().catch(() => {});
        unavailable();
      }
      const receipt = JSON.parse(new TextDecoder().decode(
        await readBoundedResponseBytes(opened, "runner_response", 2048, signal),
      )) as Record<string, unknown>;
      if (receipt.runId !== input.runId || receipt.profileId !== profileId ||
          receipt.imageDigest !== input.imageDigest || receipt.isolation !== "single-run" ||
          receipt.invocationDigest !== digest) unavailable();
      let submitted = false;
      let completed = false;
      try {
        await control.checkClaim();
        const result = await use({
          runId: input.runId, imageDigest: input.imageDigest, profileId, isolation: "single-run",
        }, {
          async fetch(request) {
            const path = new URL(request.url).pathname;
            if (request.method === "POST" && /^\/runs\/[^/]+$/.test(path)) {
              if (submitted) unavailable();
              submitted = true;
            }
            const headers = new Headers();
            for (const key of ["content-type", "x-takosumi-plan-digest", "x-takosumi-runner-budget-ms",
              "x-takosumi-private-run-files-sequence"]) {
              const value = request.headers.get(key);
              if (value !== null) headers.set(key, value);
            }
            // Reuse the relay's bounded stream. A second copy of a 50 MiB
            // source archive would compete with the original in one isolate.
            if (request.method !== "GET" && Date.now() >= expiresAt) unavailable();
            const init = {
              method: request.method, headers, redirect: "manual" as const, signal: request.signal,
              body: request.body, duplex: "half" as const,
            };
            const outgoing = new Request(root + "/relay" + path, init);
            const response = await client.fetch(outgoing);
            if (response.redirected || response.type === "opaqueredirect" ||
                (response.status >= 300 && response.status < 400)) {
              await response.body?.cancel().catch(() => {});
              unavailable();
            }
            return response;
          },
        });
        completed = true;
        return result;
      } finally {
        // A missing mutation result retains its task for recovery. Source
        // inspection and sync are read-only, one-claim tasks like Plan.
        if (!submitted || completed || ["plan", "source_sync", "compatibility_check"].includes(input.phase)) {
          const retired = await client.fetch(new Request(root + "/retire", {
            method: "POST", redirect: "manual", signal: AbortSignal.timeout(30_000),
          })).catch(() => undefined);
          await retired?.body?.cancel().catch(() => {});
          if (retired?.status !== 204 || retired.redirected || retired.type === "opaqueredirect") {
            console.warn("Private Runner cleanup pending", { runId: input.runId });
          }
        }
      }
    },
  });
}
