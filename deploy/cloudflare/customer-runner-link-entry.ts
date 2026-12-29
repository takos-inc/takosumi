/** Install this separately from the Platform, owner and Container Host.
 * The public fetch handler is inbound only. Outbound transport is exposed
 * solely to a local private Service Binding naming RunnerLinkSender. */
import { WorkerEntrypoint } from "cloudflare:workers";
import { forwardCustomerRunner, receiveCustomerRunner, type RunnerLinkEnv } from "./customer-runner-link.ts";

export class RunnerLinkSender extends WorkerEntrypoint<RunnerLinkEnv> {
  fetch(request: Request): Promise<Response> {
    return forwardCustomerRunner(request, this.env);
  }
}

export default {
  fetch(request: Request, env: RunnerLinkEnv): Promise<Response> {
    return receiveCustomerRunner(request, env);
  },
};
