import { DurableObject } from "cloudflare:workers";
import {
  createCustomerRunnerHost,
  type CustomerRunnerHostContext,
  type CustomerRunnerHostEnv,
} from "./customer-runner-host.ts";

interface PrivateHostEnv extends CustomerRunnerHostEnv {
  readonly CUSTOMER_RUNNER_DO: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

const Base = DurableObject as unknown as new (
  ctx: CustomerRunnerHostContext,
  env: CustomerRunnerHostEnv,
) => object;

/** Configure this export as a SQLite-backed DO with a `durable_object`
 * scheduling policy Container. Its named image must match the host policy. */
export class CustomerRunnerHostObject extends createCustomerRunnerHost(Base) {}

/** Service-binding entry only. Operator configuration must disable routes, custom domains,
 * workers.dev subdomains and previews; there is no customer-facing endpoint. */
export default {
  async fetch(request: Request, env: PrivateHostEnv): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/v1\/tasks\/([a-f0-9]{64})\/(?:verify|approval|open|retire|relay\/.*)$/u.exec(url.pathname);
    if (url.origin !== "https://customer-runner.internal" || url.search || url.hash || !match ||
      !env.CUSTOMER_RUNNER_DO?.idFromName || !env.CUSTOMER_RUNNER_DO?.get) {
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    const id = env.CUSTOMER_RUNNER_DO.idFromName(
      `${url.pathname.endsWith("/verify") ? "profile" : "task"}:${match[1]}`,
    );
    return env.CUSTOMER_RUNNER_DO.get(id).fetch(request);
  },
};
