import { remoteRunnerApproval } from "./remote_runner_approval.ts";
import { writeD1CustomerRunnerApproval } from "./d1_customer_runner_approval.ts";
import type { D1CustomerRunnerHostOption } from "./d1_customer_runner_registrations.ts";
import type { CustomerRunnerOwnerOptions } from "./customer_runner_owner.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import { runOwnerReceiptContext } from "./run_owner_receipts.ts";
import { executionEvidenceAuthorityFromEnv } from "./deploy_control_seam.ts";
import { enrolledRemoteConnection } from "./remote_connection_runner.ts";
import {
  takoformCustomerContainerLauncher,
  type TakoformContainerDriverOptions,
} from "./takoform_container_driver.ts";
import type { CloudflareWorkerEnv, RunnerHostComposition } from "./bindings.ts";
import type { D1RunnerRegistration, proposeD1CustomerRunner } from "./d1_connection_runner.ts";
import {
  assertRunnerProfileCatalog, DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
} from "../../core/domains/deploy-control/runner_profiles.ts";

export {
  takoformCustomerRunnerComposition,
  type TakoformCustomerRunnerRegistration,
} from "./takoform_container_driver.ts";

type ApprovedTarget = Awaited<ReturnType<typeof proposeD1CustomerRunner>>;
type Host = D1RunnerRegistration["host"];
type RemoteRegistration = {
  readonly registrationScope?: "account";
  readonly approved: ApprovedTarget;
  readonly profile: Omit<D1RunnerRegistration["profile"], "executionEvidenceAuthority">;
  readonly remote: Omit<Parameters<typeof enrolledRemoteConnection>[1], "profileId" | "imageDigest">;
  readonly takoform?: undefined;
  readonly cloudflare?: undefined;
  readonly imagePolicy: NonNullable<Host["imagePolicy"]>;
  readonly canRunInWorkspace: Host["canRunInWorkspace"];
  readonly authorize: Host["authorize"];
};
type TakoformRegistration = {
  readonly approved: ApprovedTarget;
  readonly profile: Omit<D1RunnerRegistration["profile"], "executionEvidenceAuthority">;
  readonly takoform: Omit<TakoformContainerDriverOptions, "profileId" | "imageDigest" | "imagePolicy"> & {
    readonly verifyEnrollment?: () => Promise<boolean>;
  };
  readonly remote?: undefined;
  readonly cloudflare?: undefined;
  readonly imagePolicy: NonNullable<Host["imagePolicy"]>;
  readonly canRunInWorkspace: Host["canRunInWorkspace"];
  readonly authorize: Host["authorize"];
};
type CloudflareRegistration = Omit<RemoteRegistration, "authorize" | "cloudflare"> & {
  readonly cloudflare: Pick<CustomerRunnerOwnerOptions, "accountId" | "imageName" | "instance" | "launchAuthority">;
  readonly authorize: "cloudflare-owner";
};
type Registration = RemoteRegistration | TakoformRegistration;

/** Private Worker entrypoint for both the API and RunOwner. Only consume
 * reviewed pins here. D1 resolution will withhold a rotated connection. */
export function customerRunnerComposition(
  env: CloudflareWorkerEnv, registrations: readonly Registration[],
): RunnerHostComposition {
  const release = executionEvidenceAuthorityFromEnv(env);
  if (!release) throw Error("Customer Runner requires release pins");
  const reserved = new Set([DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID]);
  const profiles = [];
  const connectionRunners = [];
  for (const registration of registrations) {
    const { profileId, target } = registration.approved;
    const { executorId, imageDigest } = target;
    if (reserved.has(executorId) || target.computeProvider !== undefined ||
        !/^sha256:[a-f0-9]{64}$/.test(imageDigest) || !registration.imagePolicy) {
      throw Error("Invalid customer Runner registration");
    }
    let host: Host;
    if (registration.takoform !== undefined) {
      if (registration.remote !== undefined || typeof registration.takoform.contextForRun !== "function") {
        throw Error("Invalid customer Runner registration");
      }
      const launcher = takoformCustomerContainerLauncher(env, {
        ...registration.takoform,
        profileId,
        imageDigest,
        imagePolicy: registration.imagePolicy,
      });
      host = {
        withIsolatedRunner: launcher.withIsolatedRunner,
        ...(launcher.launchVerifier ? { launchVerifier: launcher.launchVerifier } : {}),
        imagePolicy: registration.imagePolicy,
        canRunInWorkspace: registration.canRunInWorkspace,
        authorize: registration.authorize,
      };
    } else if (registration.remote !== undefined && typeof registration.remote.contextForRun === "function") {
      host = {
        ...enrolledRemoteConnection(env, { ...registration.remote, profileId, imageDigest }),
        ...(registration.registrationScope === "account" ? { registrationScope: "account" as const } : {}),
        imagePolicy: registration.imagePolicy,
        canRunInWorkspace: registration.canRunInWorkspace,
        authorize: registration.authorize,
      };
    } else {
      throw Error("Invalid customer Runner registration");
    }
    reserved.add(executorId);
    connectionRunners.push({ target: Object.freeze({ ...target }), host });
    profiles.push({
      ...registration.profile, id: profileId, executorId,
      executionEvidenceAuthority: {
        ...release, executorArtifact: { digest: imageDigest as `sha256:${string}`, immutable: true as const },
      },
    });
  }
  assertRunnerProfileCatalog(profiles, { rejectUnknownKeys: true });
  return { profiles, connectionRunners };
}

/** Reviewed host code only. API requests may resolve a target, but must
 * never consume a launch approval or open an execution storage context. */
export type OwnerRunnerRegistration =
  | (Omit<RemoteRegistration, "remote" | "authorize"> & {
      readonly authorize: Host["authorize"] | "task-owner";
      readonly remote: Omit<RemoteRegistration["remote"], "contextForRun">;
    })
  | (Omit<TakoformRegistration, "takoform" | "authorize"> & {
      readonly authorize: Host["authorize"];
      readonly takoform: Omit<TakoformRegistration["takoform"], "contextForRun">;
    })
  | (Omit<CloudflareRegistration, "remote"> & {
      readonly remote: Omit<RemoteRegistration["remote"], "contextForRun">;
    });

export function ownerRunnerComposition(
  env: CloudflareWorkerEnv, registrations: readonly OwnerRunnerRegistration[],
  storage?: import("./connection_run_relay.ts").ContainerHostContext["storage"],
): RunnerHostComposition {
  if (!Array.isArray(registrations) || !registrations.length || env.TAKOSUMI_RUNNER_HOST_COMPOSITION)
    throw new Error("Invalid customer Runner catalog");
  return customerRunnerComposition(env, registrations.map((item): Registration => {
    const { workspaceId } = item.approved.target;
    const contextForRun = async (runId: string) => {
      if (!storage) throw new Error("Customer Runner requires a RunOwner");
      return runOwnerReceiptContext(storage, workspaceId, runId);
    };
    if (item.takoform !== undefined) {
      const authorize = item.authorize;
      if (typeof authorize !== "function") throw new Error("Customer Runner approval policy missing");
      return {
        ...item,
        takoform: { ...item.takoform, contextForRun },
        async authorize(input, control) {
          if (input.workspaceId !== workspaceId) throw new Error("Customer Runner scope unavailable");
          await contextForRun(input.runId);
          return authorize(input, control);
        },
      };
    }
    if (item.cloudflare !== undefined) {
      const controlDb = env.TAKOSUMI_CONTROL_DB;
      if (!controlDb || item.remote.origin !== "https://customer-runner.internal") {
        throw new Error("Cloudflare customer Runner owner is not configured");
      }
      const host: D1CustomerRunnerHostOption = {
        hostOptionId: item.approved.profileId, destinationLabel: item.imagePolicy.label,
        ...(item.registrationScope === "account" ? { registrationScope: "account" as const } : {}),
        target: item.approved.target, profileId: item.approved.profileId,
        imagePolicy: item.imagePolicy, canRunInWorkspace: item.canRunInWorkspace,
      };
      return { ...item, remote: { ...item.remote, contextForRun },
        async authorize(input, control) {
          if (input.workspaceId !== workspaceId) throw new Error("Customer Runner scope unavailable");
          await contextForRun(input.runId);
          // This composition is retained by the RunOwner DO across Runs. A
          // first-primary session belongs to one authorization attempt only;
          // its direct D1 reads share this session, then the next attempt
          // starts with a fresh one. Other authority ports read independently.
          const owner: CustomerRunnerOwnerOptions = {
            db: storedOwnerDatabase(controlDb), target: item.approved.target,
            profileId: item.approved.profileId, ...item.cloudflare,
            imagePolicy: item.imagePolicy, canRunInWorkspace: item.canRunInWorkspace,
          };
          return writeD1CustomerRunnerApproval(owner, host, input, control);
        },
      };
    }
    const authorize = item.authorize === "task-owner" ? remoteRunnerApproval(item.remote) : item.authorize;
    if (typeof authorize !== "function") throw new Error("Customer Runner approval policy missing");
    return {
      ...item,
      remote: { ...item.remote, contextForRun },
      async authorize(input, control) {
        if (input.workspaceId !== workspaceId) throw new Error("Customer Runner scope unavailable");
        await contextForRun(input.runId);
        return authorize(input, control);
      },
    };
  }));
}
