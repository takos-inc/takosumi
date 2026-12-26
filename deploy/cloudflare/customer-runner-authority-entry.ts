import { CUSTOMER_RUNNER_OWNER_ORIGIN } from "./customer-runner-owner.ts";
import { cloudflareCustomerRunnerAuthorityFor } from "../../worker/src/customer_runner_env.ts";
import { createCustomerRunnerOwnerHandler } from "../../worker/src/customer_runner_owner.ts";
import { readD1CustomerRunnerApprovedTask } from "../../worker/src/d1_customer_runner_approval.ts";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";

interface AuthorityEnv {
  readonly TAKOSUMI_CONTROL_DB?: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"];
  readonly TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER?: string;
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
      const { options, host } = cloudflareCustomerRunnerAuthorityFor(env);
      const handle = createCustomerRunnerOwnerHandler({ ...options,
        readApprovedTask: readD1CustomerRunnerApprovedTask(options, host) });
      return handle(request);
    } catch {
      return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
    }
  },
};
