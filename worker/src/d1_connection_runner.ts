import { bindConnectionReader } from "./connection_recovery.ts";
import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import {
  createConnectionRunner, proposeCustomerRunner, type ConnectionRunnerHost, type ConnectionRunnerInvocation, type ConnectionRunnerTarget,
} from "../../core/domains/deploy-control/connection_runner.ts";
import {
  prepareConnectionLaunch, refuseConnectionLaunch as refused, type LaunchApproval,
} from "../../core/domains/deploy-control/connection_launch.ts";
import { OpenTofuControllerError } from "../../core/domains/deploy-control/errors.ts";
import type { OpenTofuRunner, OpenTofuRunnerExecutorRegistry, RunExecutionControl } from "../../core/domains/deploy-control/runner_contract.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import type { D1Database, RunnerHostComposition } from "./bindings.ts";
import { createCloudflareD1OpenTofuControlStore, verifyD1OpenTofuLedgerSchemaPredeployed } from "./d1_opentofu_store.ts";

// Recheck the connection snapshot, ownership and lease in the INSERT itself.
// Neither a new lease nor a new approval can reopen a previously claimed Run.
export async function claimD1ConnectionLaunch(
  db: D1Database, input: ConnectionRunnerInvocation, control: RunExecutionControl, approval: LaunchApproval,
) {
  const { lease, approvalDigest, invocationDigest, deadline } = await prepareConnectionLaunch(input, control, approval);
  const row = await db.prepare("select connection_json from connections where id=? and owner_account_id=? and status='verified'")
    .bind(input.connectionId, input.ownerAccountId).first<{ connection_json: string }>();
  if (!row) refused();
  const connection = { ...JSON.parse(row.connection_json), ownerAccountId: input.ownerAccountId };
  if (await stableJsonDigest(connection) !== input.connectionRevision) refused();
  control.signal?.throwIfAborted();
  const eligible = `from runs r join runs p on p.id=?3 and p.space_id=r.space_id and p.installation_id=r.installation_id
      join capsules c on c.id=r.installation_id and c.space_id=r.space_id
      join connections k on k.id=?4 and k.owner_account_id=c.owner_account_id
    where k.connection_json=?5 and k.status='verified' and (k.space_id is null or k.space_id=r.space_id)
      and c.owner_account_id=?6 and c.management_state='active' and c.status<>'destroyed'
      and c.ownership_epoch=json_extract(p.run_json,'$.ownershipEpoch')
      and c.management_epoch=json_extract(p.run_json,'$.appManagementEpoch')
      and r.id=?7 and r.status='running' and r.lease_token=?8 and r.space_id=?9 and r.installation_id=?10
      and json_extract(r.run_json,'$.id')=r.id and json_extract(r.run_json,'$.status')=r.status
      and json_extract(r.run_json,'$.workspaceId')=r.space_id and json_extract(r.run_json,'$.capsuleId')=r.installation_id
      and json_extract(r.run_json,'$.createdBy')=?11 and json_extract(r.run_json,'$.runnerProfileId')=?12
      and json_extract(p.run_json,'$.id')=p.id and json_extract(p.run_json,'$.status')=p.status
      and json_extract(p.run_json,'$.workspaceId')=p.space_id and json_extract(p.run_json,'$.capsuleId')=p.installation_id
      and json_extract(p.run_json,'$.runnerProfileId')=?12
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=?12
      and json_extract(p.run_json,'$.runnerAssignment.executorId')=?13
      and json_type(p.run_json,'$.runnerAssignment.connectionBacked')='true'
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')=?14
      and ((?15='plan' and r.id=p.id and p.type in ('plan','destroy_plan','drift_check'))
        or (p.status='succeeded' and json_extract(r.run_json,'$.planRunId')=p.id
          and json_extract(r.run_json,'$.operation')=json_extract(p.run_json,'$.operation')
          and ((?15='apply' and r.type='apply' and p.type='plan' and json_extract(p.run_json,'$.operation') in ('create','update'))
            or (?15='destroy' and r.type='destroy_apply' and p.type='destroy_plan' and json_extract(p.run_json,'$.operation')='destroy'))))
      and exists (select 1 from _takosumi_control_schema_maintenance
        where singleton=1 and active=0 and migration_bypass=0)
      and typeof(r.heartbeat_at)='integer'
      and cast(strftime('%s','now') as integer)*1000+cast(substr(strftime('%f','now'),4,3) as integer)
        < min(?16,r.heartbeat_at+?17)
    `;
  const leaseToken = lease.leaseToken;
  const params = [approvalDigest, invocationDigest, input.planRunId, input.connectionId, row.connection_json,
      input.ownerAccountId, input.runId, leaseToken, input.workspaceId, input.capsuleId, input.requestedBy,
      input.profileId, input.executorId, input.computeProvider === "operator" ? "false" : "true",
      input.phase, Math.floor(deadline), RUN_HEARTBEAT_STALE_MS] as const;
  const claimed = await db.prepare(`insert into connection_runner_launches(run_id, approval_digest, invocation_digest)
    select r.id, ?1, ?2 ${eligible} on conflict do nothing returning run_id`)
    .bind(...params).first<{run_id:string}>();
  if (claimed?.run_id !== input.runId || Date.now() >= deadline) refused();
  control.signal?.throwIfAborted();

  // A cold start can outlive the lease. Check the original claim and all
  // live predicates together, without reserving a second launch.
  return async () => {
    control.signal?.throwIfAborted();
    if (Date.now() >= deadline || control.runLease?.leaseToken !== leaseToken) refused();
    const live = await storedOwnerDatabase(db).prepare(`select r.id as run_id ${eligible}
      and exists (select 1 from connection_runner_launches l where l.run_id=r.id
        and l.approval_digest=?1 and l.invocation_digest=?2)`)
      .bind(...params).first<{run_id:string}>();
    if (live?.run_id !== input.runId || Date.now() >= deadline) refused();
    control.signal?.throwIfAborted();
  };
}

/** Private, single-launch control. Never copy this object into the guest job. */
export interface D1LaunchControl extends RunExecutionControl {
  readonly approvalExpiresAt: number;
  readonly checkClaim: () => Promise<void>;
}

export type D1RunnerRegistration = {
  readonly target: ConnectionRunnerTarget;
  readonly profile: Omit<RunnerProfile, "id" | "executorId">;
  readonly host: Omit<ConnectionRunnerHost<LaunchApproval, D1LaunchControl>,
    "getOwnership" | "getConnection" | "imageArtifact">;
};

async function runnerStore(db: D1Database) {
  await verifyD1OpenTofuLedgerSchemaPredeployed(db);
  if (!await db.prepare("select version from schema_migrations where version=82").first()) refused();
  return createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
}

/** Operator preparation only. Approval is independent and must pin this exact
 * proposal on both the Worker and task host before the profile is enabled. */
export async function proposeD1CustomerRunner(db: D1Database, target: ConnectionRunnerTarget,
  host: Pick<D1RunnerRegistration["host"], "canRunInWorkspace"> & {
    readonly imagePolicy: NonNullable<D1RunnerRegistration["host"]["imagePolicy"]>;
  }) {
  if (target.executorId === DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target.executorId)) refused();
  const store = await runnerStore(db);
  return proposeCustomerRunner(target, {
    getConnection: id => store.getConnection(id),
    canRunInWorkspace: (account, workspace) => host.canRunInWorkspace(account, workspace),
    imagePolicy: host.imagePolicy,
  });
}

/** Private composition only. Explicitly enable the resulting profile in both the API and RunOwner. */
export async function d1ConnectionRunnerComposition(
  db: D1Database, registrations: readonly D1RunnerRegistration[],
): Promise<RunnerHostComposition> {
  const store = await runnerStore(db);
  const owners = new D1AppOwnershipStore(db, store);
  const profiles: RunnerProfile[] = [];
  const executors = new Map<string, OpenTofuRunner>();
  const reserved = new Set([DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID]);
  for (const { host, profile, target } of registrations) {
    const { executorId } = target;
    // platformExecutionEvidenceReleasePins binds the relay to runnerArtifact
    // and the OCI image to executorArtifact. Never accept the relay as the image.
    const artifact = profile.executionEvidenceAuthority?.executorArtifact;
    if (reserved.has(executorId) ||
        artifact?.immutable !== true || artifact.digest !== target.imageDigest) refused();
    reserved.add(executorId);
    const binding = await createConnectionRunner<LaunchApproval>(target, {
      imageArtifact: "executorArtifact",
      getConnection: id => store.getConnection(id),
      getOwnership: id => owners.getOwnership(id),
      ...(host.launchVerifier ? { launchVerifier: host.launchVerifier } : {}),
      ...(host.imagePolicy ? { imagePolicy: host.imagePolicy } : {}),
      canRunInWorkspace: (account, workspace) => host.canRunInWorkspace(account, workspace),
      authorize: (invocation, control) => host.authorize(invocation, control),
      async withIsolatedRunner(invocation, control, dispatch, approval) {
        const checkClaim = await claimD1ConnectionLaunch(db, invocation, control, approval);
        const launchControl = Object.freeze({
          ...control, checkClaim, approvalExpiresAt: approval.expiresAt,
        });
        return host.withIsolatedRunner(invocation, launchControl,
          async (executor, receipt, beforeSend) => {
            // Finish host readiness before Core refreshes access and image trust.
            if (beforeSend) await beforeSend();
            return dispatch(executor, receipt, checkClaim);
          }, approval);
      },
    }).catch((error: unknown) => {
      if (error instanceof OpenTofuControllerError &&
          (error.details as { reason?: string } | undefined)?.reason === "runner_connection_unavailable") return undefined;
      throw error;
    });
    if (!binding) continue;
    profiles.push({ ...profile, id: binding.profileId, executorId });
    bindConnectionReader(binding.runner, target, binding.connectionRevision, binding.profileId, host.withIsolatedRunner);
    executors.set(executorId, binding.runner);
  }
  return { profiles, executors };
}

// The API and RunOwner use the same enabled list. A rotated connection must
// be enrolled with its new profile ID before any new Run can use it.
export async function resolveD1RunnerExecutors(db: D1Database, options: {
  readonly runnerProfiles?: readonly RunnerProfile[];
  readonly defaultRunnerProfileId?: string;
  readonly runnerExecutors?: OpenTofuRunnerExecutorRegistry;
  readonly connectionRunners?: RunnerHostComposition["connectionRunners"];
}) {
  const executors = new Map(options.runnerExecutors);
  const catalog = new Map<string, D1RunnerRegistration & {profile: RunnerProfile}>();
  for (const { target, host } of options.connectionRunners ?? []) {
    const profile = options.runnerProfiles?.find(item => item.executorId === target.executorId);
    if (!profile) continue;
    if (profile.id === options.defaultRunnerProfileId || executors.has(target.executorId) || catalog.has(target.executorId)) refused();
    catalog.set(target.executorId, { target, host, profile });
  }
  if (catalog.size) {
    const active = await d1ConnectionRunnerComposition(db, [...catalog.values()]);
    for (const profile of active.profiles) {
      const executor = active.executors?.get(profile.executorId);
      if (executor && catalog.get(profile.executorId)?.profile.id === profile.id) executors.set(profile.executorId, executor);
    }
  }
  return executors;
}
