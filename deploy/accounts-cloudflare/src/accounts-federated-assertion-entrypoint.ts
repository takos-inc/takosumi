/// <reference path="../../../worker/src/cloudflare-workers-rpc.d.ts" />
import { WorkerEntrypoint } from "cloudflare:workers";
import type { CloudflareWorkerEnv } from "./handler.ts";
import { isHostedGrantCurrent, isStagingAccountAllowed, issueHostedFederatedAssertion, revokeHostedGrantForSession, type HostedFederatedAssertionInput, type HostedFederatedAssertionPort, type HostedFederatedGrantRef, type HostedFederatedGrantStatusPort } from "./accounts-federated-assertion.ts";

/** Private service-binding capability. No HTTP handler or general signer. */
export class AccountsFederatedAssertion extends WorkerEntrypoint<CloudflareWorkerEnv> implements HostedFederatedAssertionPort {
  async issueForHostedSession(input: HostedFederatedAssertionInput): Promise<string | undefined> {
    return issueHostedFederatedAssertion(this.env, input);
  }
  async isHostedGrantCurrent(input: HostedFederatedGrantRef): Promise<boolean> {
    return isHostedGrantCurrent(this.env, input);
  }
  async revokeHostedGrantForSession(input: HostedFederatedGrantRef): Promise<boolean> {
    return revokeHostedGrantForSession(this.env, input);
  }
}

/** The Account receiver gets status only: no signing or revocation method. */
export class AccountsFederatedGrantStatus extends WorkerEntrypoint<CloudflareWorkerEnv> implements HostedFederatedGrantStatusPort {
  async isStagingAccountAllowed(input: { subject: string }): Promise<boolean> {
    return isStagingAccountAllowed(this.env, input);
  }
  async isHostedGrantCurrent(input: HostedFederatedGrantRef): Promise<boolean> {
    return isHostedGrantCurrent(this.env, input);
  }
}
