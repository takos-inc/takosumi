import { CUSTOMER_RUNNER_OWNER_ORIGIN } from "./customer-runner-owner.ts";
import { cloudflareCustomerRunnerAuthoritiesFor } from "../../worker/src/customer_runner_env.ts";
import { createCustomerRunnerOwnerHandler } from "../../worker/src/customer_runner_owner.ts";
import { readD1CustomerRunnerApprovedTask } from "../../worker/src/d1_customer_runner_approval.ts";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";

interface AuthorityEnv {
  readonly TAKOSUMI_CONTROL_DB?: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"];
  readonly TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER?: string;
}

/** Route selection is not an approval. The selected owner handler rechecks the
 * original request, active registration, D1 approval and current Run lease. */
async function selector(request: Request, path: string): Promise<string | null> {
  if (request.method !== "POST" || request.headers.get("content-type") !== "application/json" ||
    !request.body || request.signal.aborted) return null;
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > 1024)) return null;
  const reader = request.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1024) return null;
      chunks.push(part.value);
    }
  } catch { return null; }
  finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const keys = path === "/v1/runner-owner/profile" ? ["profileId", "nonce"] : ["invocationDigest", "nonce"];
  if (Object.keys(row).sort().join() !== keys.sort().join() ||
    typeof row.nonce !== "string") return null;
  const selected = path === "/v1/runner-owner/profile" ? row.profileId : row.invocationDigest;
  return typeof selected === "string" &&
      (path === "/v1/runner-owner/profile" ? /^oci-[a-f0-9]{64}$/u : /^sha256:[a-f0-9]{64}$/u).test(selected)
    ? selected : null;
}

/** Deploy only as an optional private Service Binding target. No Platform
 * entrypoint imports this module and there is no public routing fallback. */
export default {
  async fetch(request: Request, env: AuthorityEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== CUSTOMER_RUNNER_OWNER_ORIGIN || url.search || url.hash ||
      !["/v1/runner-owner/profile", "/v1/runner-owner/task"].includes(url.pathname)) {
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    try {
      const authorities = cloudflareCustomerRunnerAuthoritiesFor(env);
      let selected = authorities[0];
      if (authorities.length === 2) {
        const value = await selector(request, url.pathname);
        if (!value) return new Response(null, { status: 400, headers: { "cache-control": "no-store" } });
        const profileId = url.pathname === "/v1/runner-owner/profile" ? value
          : (await authorities[0]!.options.db.prepare(`select profile_id from customer_runner_task_approvals
              where invocation_digest=?`).bind(value).first<{ profile_id: string }>())?.profile_id;
        selected = authorities.find((candidate) => candidate.options.profileId === profileId);
        if (!selected) return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
      }
      if (!selected) return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
      const { options, host } = selected;
      const handle = createCustomerRunnerOwnerHandler({ ...options,
        readApprovedTask: readD1CustomerRunnerApprovedTask(options, host) });
      return handle(request);
    } catch {
      return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
    }
  },
};
