/// <reference path="../../../worker/src/cloudflare-workers-rpc.d.ts" />
import { WorkerEntrypoint } from "cloudflare:workers";
import type { AuthStagingEnv } from "./staging-owner-bundle.ts";
import { resolveCapsuleOwnerSubject, type CapsuleOwnerSubjectInput } from "./capsule-owner-subject.ts";

/** Private Platform service binding only. No HTTP or general subject lookup. */
export class CapsuleOwnerSubject extends WorkerEntrypoint<AuthStagingEnv> {
  async ownerSubject(input: CapsuleOwnerSubjectInput): Promise<string> {
    return resolveCapsuleOwnerSubject(this.env, input);
  }
}
