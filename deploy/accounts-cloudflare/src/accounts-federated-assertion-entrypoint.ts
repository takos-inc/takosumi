/// <reference path="../../../worker/src/cloudflare-workers-rpc.d.ts" />
import { WorkerEntrypoint } from "cloudflare:workers";
import type { CloudflareWorkerEnv } from "./handler.ts";
import { issueHostedFederatedAssertion, type HostedFederatedAssertionInput, type HostedFederatedAssertionPort } from "./accounts-federated-assertion.ts";

/** Private service-binding capability. No HTTP handler or general signer. */
export class AccountsFederatedAssertion extends WorkerEntrypoint<CloudflareWorkerEnv> implements HostedFederatedAssertionPort {
  async issueForHostedSession(input: HostedFederatedAssertionInput): Promise<string | undefined> {
    return issueHostedFederatedAssertion(this.env, input);
  }
}
