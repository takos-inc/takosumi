import type { RunnerRegistrationPort, RunnerHostOption, RunnerRegistration } from "../../contract/runner-registrations.ts";
import type { ConnectionRunnerTarget, ConnectionRunnerHost } from "../../core/domains/deploy-control/connection_runner.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { workspaceAccountAuthorityAllowed } from "../../core/domains/workspaces/membership_authority.ts";
import { proposeD1CustomerRunner, type D1RunnerRegistration } from "./d1_connection_runner.ts";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import {
  createD1CustomerRunnerSchemaScope, hasRunnerScopeColumn,
  type CustomerRunnerSchemaHead, type D1CustomerRunnerSchemaScope,
} from "./d1_customer_runner_schema_scope.ts";
import type { D1Database } from "./bindings.ts";

/** An operator-verified launch capability; a Provider Connection alone is not a host. */
export interface D1CustomerRunnerHostOption {
  /** Explicit operator catalog choice; absent means the existing Workspace scope. */
  readonly registrationScope?: "account";
  readonly hostOptionId: string;
  readonly destinationLabel: string;
  readonly target: ConnectionRunnerTarget;
  readonly profileId: string;
  /** Profile-only readiness. Must not approve a task, launch a guest or require enrollment. */
  readonly offerVerifier?: NonNullable<ConnectionRunnerHost["launchVerifier"]>;
  readonly imagePolicy: NonNullable<ConnectionRunnerHost["imagePolicy"]>;
  readonly canRunInWorkspace: ConnectionRunnerHost["canRunInWorkspace"];
}

interface EnrollmentRow {
  readonly id: string;
  readonly profile_id: string;
  readonly owner_account_id: string;
  readonly workspace_id: string;
  readonly scope_kind: "account" | "workspace";
  readonly connection_id: string;
  readonly connection_revision: string;
  readonly host_option_id: string;
  readonly executor_id: string;
  readonly image_digest: string;
  readonly revision: number;
  readonly status: "active" | "retired";
}

const digest = /^sha256:[a-f0-9]{64}$/u;
const profileId = /^oci-[a-f0-9]{64}$/u;
const optionId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
function unavailable(): never { throw new Error("Customer Runner destination unavailable"); }

async function schema(db: D1Database, scope: D1CustomerRunnerSchemaScope): Promise<CustomerRunnerSchemaHead> {
  return scope.currentHead(db);
}

async function currentOption(db: D1Database, host: D1CustomerRunnerHostOption, subject: string,
  scope: D1CustomerRunnerSchemaScope) {
  const target = host.target;
  const accountScope = host.registrationScope === "account";
  if (!optionId.test(host.hostOptionId) || !profileId.test(host.profileId) ||
    !digest.test(target.imageDigest) || target.computeProvider === "operator" ||
    target.ownerAccountId !== subject || !target.workspaceId ||
    target.imageDigest !== host.imagePolicy.standardImageDigest ||
    target.executorId !== host.imagePolicy.standardExecutorId ||
    !host.destinationLabel || host.destinationLabel.length > 128) return;
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const [connection, workspace, actor, profile, proposal, physicalWorkspace] = await Promise.all([
    store.getConnection(target.connectionId), store.getWorkspace(target.workspaceId),
    store.getWorkspaceMember(target.workspaceId, subject), store.getRunnerProfile(host.profileId),
    proposeD1CustomerRunner(db, target, host, scope).catch(() => undefined),
    db.prepare("select management_state,owner_user_id,workspace_type from workspaces where id=?")
      .bind(target.workspaceId).first<{ management_state: string; owner_user_id: string; workspace_type: string }>(),
  ]);
  if (!connection || !workspace || workspace.archivedAt || physicalWorkspace?.management_state !== "active" ||
    !profile || !proposal || proposal.profileId !== host.profileId ||
    !workspaceAccountAuthorityAllowed({ actorAccountId: subject, expectedWorkspace: workspace,
      expectedActor: actor, requireCurrentMembership: accountScope }) ||
    profile.id !== host.profileId || profile.executorId !== target.executorId ||
    profile.lifecycle.state !== "active" || profile.availability.state !== "available" ||
    profile.executionEvidenceAuthority?.executorArtifact.immutable !== true ||
    profile.executionEvidenceAuthority.executorArtifact.digest !== target.imageDigest ||
    profile.secretExposurePolicy?.providerCredentials !== "runner-only" ||
    profile.secretExposurePolicy.tenantWorkerOperatorSecrets !== "forbidden" ||
    connection.id !== target.connectionId || connection.ownerAccountId !== subject ||
    connection.status !== "verified") return;
  if (accountScope) {
    if (connection.scope !== "personal" || workspace.type !== "personal" ||
      workspace.ownerUserId !== subject || physicalWorkspace.owner_user_id !== subject ||
      physicalWorkspace.workspace_type !== "personal") return;
    const personal = await db.prepare(`select id from workspaces
      where owner_user_id=? and workspace_type='personal'
        and json_extract(record_json,'$.archivedAt') is null
      order by created_at,id limit 1`).bind(subject).first<{ id: string }>();
    if (personal?.id !== target.workspaceId) return;
  }
  const physical = await db.prepare("select connection_json,status,space_id,owner_account_id from connections where id=?")
    .bind(connection.id).first<{ connection_json: string; status: string; space_id: string | null; owner_account_id: string }>();
  if (!physical || physical.status !== "verified" || physical.owner_account_id !== subject ||
    physical.space_id !== (connection.scope === "workspace" ? target.workspaceId : null)) return;
  const revision = await stableJsonDigest(connection);
  let stored: unknown;
  try { stored = JSON.parse(physical.connection_json); } catch { return; }
  if (typeof stored !== "object" || !stored || Array.isArray(stored) ||
    await stableJsonDigest({ ...stored, ownerAccountId: subject }) !== revision) return;
  const published: RunnerHostOption = {
    hostOptionId: host.hostOptionId, connectionId: connection.id,
    connectionName: connection.displayName?.trim() || host.destinationLabel, destinationLabel: host.destinationLabel,
    providerSource: connection.providerSource,
    standardImageDigest: target.imageDigest as `sha256:${string}`,
    expectedConnectionRevision: revision as `sha256:${string}`, costOwner: "customer",
  };
  return { published, physical };
}

/** Probe only on a user offer or opt-in. Each actual dispatch independently
 * verifies the live host after the durable enrollment check. */
async function verifiedOption(db: D1Database, host: D1CustomerRunnerHostOption, subject: string,
  scope: D1CustomerRunnerSchemaScope) {
  const option = await currentOption(db, host, subject, scope);
  if (!option) return;
  const verifier = host.offerVerifier;
  if (!verifier) return option;
  if (verifier.verifyBeforeRegistration !== true || verifier.profileId !== host.profileId ||
    verifier.imageDigest !== host.target.imageDigest) return;
  try {
    if (await verifier.verify() === true) return option;
  } catch { /* An unavailable host cannot be offered. */ }
}

function project(row: EnrollmentRow, host: D1CustomerRunnerHostOption | undefined, active: boolean): RunnerRegistration {
  return { id: row.id, profileId: row.profile_id, connectionId: row.connection_id,
    hostOptionId: row.host_option_id,
    ...(row.scope_kind === "workspace" ? { workspaceId: row.workspace_id } : {}),
    destinationLabel: host?.destinationLabel ?? "Customer Runner",
    imageDigest: row.image_digest as `sha256:${string}`, revision: row.revision,
    status: active ? "active" : "unavailable" };
}

export function createD1CustomerRunnerRegistrationPort(
  db: D1Database, hosts: readonly D1CustomerRunnerHostOption[],
): RunnerRegistrationPort & { customerRunnerApprovalRequired(profile: string): Promise<boolean> } {
  const catalog = new Map(hosts.map(host => [host.hostOptionId, host]));
  if (catalog.size !== hosts.length || hosts.some(host => !optionId.test(host.hostOptionId))) unavailable();
  return {
    async customerRunnerApprovalRequired(profile: string) {
      // Unknown, retired and unavailable profiles are never recast as free local execution.
      return profile !== DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
    },
    async list(subject, workspaceId) {
      const scope = createD1CustomerRunnerSchemaScope(db);
      const head = await schema(db, scope);
      if (!subject) unavailable();
      const options: RunnerHostOption[] = [];
      const checked = new Map<string, Awaited<ReturnType<typeof verifiedOption>>>();
      async function check(host: D1CustomerRunnerHostOption) {
        if (!checked.has(host.hostOptionId)) {
          checked.set(host.hostOptionId, await verifiedOption(db, host, subject, scope));
        }
        return checked.get(host.hostOptionId);
      }
      for (const host of hosts) {
        if (head === 83 && host.registrationScope === "account") continue;
        if ((host.registrationScope === "account") !== (workspaceId === undefined) ||
          (workspaceId && host.target.workspaceId !== workspaceId) ||
          host.target.ownerAccountId !== subject) continue;
        const current = await check(host);
        if (current) options.push(current.published);
      }
      const result = await db.prepare(`select id,profile_id,owner_account_id,workspace_id,
        ${hasRunnerScopeColumn(head) ? "scope_kind" : "'workspace' as scope_kind"},connection_id,
        connection_revision,host_option_id,executor_id,image_digest,revision,status
        from customer_runner_registrations where owner_account_id=? and status='active'
          and (? is null or ${hasRunnerScopeColumn(head) ? "(scope_kind='workspace' and workspace_id=?)" : "workspace_id=?"})
          and (select max(version) from schema_migrations)=${head}
        order by created_at,id`)
        .bind(subject, workspaceId ?? null, workspaceId ?? null).all<EnrollmentRow>();
      const registrations: RunnerRegistration[] = [];
      for (const row of result.results ?? []) {
        const host = catalog.get(row.host_option_id);
        const current = host && await check(host);
        const active = !!current && row.profile_id === host.profileId &&
          row.scope_kind === (host.registrationScope ?? "workspace") &&
          row.workspace_id === host.target.workspaceId && row.connection_id === host.target.connectionId &&
          row.executor_id === host.target.executorId && row.image_digest === host.target.imageDigest &&
          row.connection_revision === current.published.expectedConnectionRevision;
        registrations.push(project(row, host, active));
      }
      if (head === 83 && (await db.prepare("select max(version) as version from schema_migrations")
        .first<{ version: number | null }>())?.version !== 83) unavailable();
      return { options, registrations };
    },
    async register(input) {
      const scope = createD1CustomerRunnerSchemaScope(db);
      const head = await schema(db, scope);
      const host = catalog.get(input.hostOptionId);
      if (!host || (head === 83 && host.registrationScope === "account") ||
        input.acceptedCustomerComputeCost !== true ||
        (host.registrationScope === "account" ? input.workspaceId !== undefined :
          !input.workspaceId || input.workspaceId !== host.target.workspaceId) ||
        input.connectionId !== host.target.connectionId) unavailable();
      const scopeKind = host.registrationScope ?? "workspace";
      const physicalWorkspaceId = host.target.workspaceId;
      const current = await verifiedOption(db, host, input.subject, scope);
      if (!current || input.expectedConnectionRevision !== current.published.expectedConnectionRevision) unavailable();
      // Keep the physical connection, Workspace and profile check in the INSERT.
      // A concurrent revoke cannot be converted into a newly active enrollment.
      const id = `crr_${crypto.randomUUID().replaceAll("-", "")}`;
      const now = new Date().toISOString();
      const inserted = await db.prepare(`insert into customer_runner_registrations
        (id,profile_id,owner_account_id,workspace_id,${hasRunnerScopeColumn(head) ? "scope_kind," : ""}connection_id,connection_revision,
          host_option_id,executor_id,image_digest,revision,status,created_at,updated_at)
        select ?,?,?,?,${hasRunnerScopeColumn(head) ? "?," : ""}?,?,?,?,?,1,'active',?,? from connections k
        join workspaces w on w.id=? and w.management_state='active'
        join runner_profiles p on p.id=?
        where k.id=? and k.owner_account_id=? and k.status='verified'
          and k.connection_json=? and
            ((?='account' and k.space_id is null and w.owner_user_id=? and w.workspace_type='personal'
              and json_extract(w.record_json,'$.archivedAt') is null
              and w.id=(select id from workspaces where owner_user_id=? and workspace_type='personal'
                and json_extract(record_json,'$.archivedAt') is null
                order by created_at,id limit 1)
              and exists (select 1 from workspace_members wm where wm.workspace_id=w.id
                and wm.account_id=? and wm.status='active'
                and exists (select 1 from json_each(wm.record_json,'$.roles') role
                  where role.value in ('owner','admin'))))
            or (?='workspace' and (k.space_id is null or k.space_id=w.id)))
          and json_extract(p.record_json,'$.executorId')=?
          and exists (select 1 from _takosumi_control_schema_maintenance
            where singleton=1 and active=0 and migration_bypass=0)
          and (select max(version) from schema_migrations)=${head}
        on conflict do nothing returning id`)
        .bind(id,host.profileId,input.subject,physicalWorkspaceId,
          ...(hasRunnerScopeColumn(head) ? [scopeKind] : []),input.connectionId,
          input.expectedConnectionRevision,input.hostOptionId,host.target.executorId,
          host.target.imageDigest,now,now,physicalWorkspaceId,host.profileId,
          input.connectionId,input.subject,current.physical.connection_json,
          scopeKind,input.subject,input.subject,input.subject,scopeKind,
          host.target.executorId).first<{ id: string }>();
      if (!inserted) unavailable();
      return { registration: { id, profileId: host.profileId, connectionId: input.connectionId,
        hostOptionId: input.hostOptionId,
        ...(scopeKind === "workspace" ? { workspaceId: physicalWorkspaceId } : {}),
        destinationLabel: host.destinationLabel, imageDigest: host.target.imageDigest as `sha256:${string}`,
        revision: 1, status: "active" } };
    },
    async remove(input) {
      await schema(db, createD1CustomerRunnerSchemaScope(db));
      if (!input.subject || !input.id || !Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision < 1) return false;
      const removed = await db.prepare(`update customer_runner_registrations
        set status='retired',revision=revision+1,updated_at=?
        where id=? and owner_account_id=? and revision=? and status='active'
          and exists (select 1 from _takosumi_control_schema_maintenance
            where singleton=1 and active=0 and migration_bypass=0)
        returning id`).bind(new Date().toISOString(),input.id,input.subject,input.expectedRevision)
        .first<{ id: string }>();
      return removed?.id === input.id;
    },
  };
}

/** Exact active registration check for launch admission; stale pins fail closed. */
export async function currentD1CustomerRunnerEnrollment(
  db: D1Database, host: D1CustomerRunnerHostOption,
  scope: D1CustomerRunnerSchemaScope = createD1CustomerRunnerSchemaScope(db),
): Promise<RunnerRegistration | undefined> {
  const head = await schema(db, scope);
  if (head === 83 && host.registrationScope === "account") return;
  const current = await currentOption(db, host, host.target.ownerAccountId, scope);
  if (!current) return;
  const row = await db.prepare(`select id,profile_id,owner_account_id,workspace_id,
    ${hasRunnerScopeColumn(head) ? "scope_kind" : "'workspace' as scope_kind"},
    connection_id,connection_revision,host_option_id,executor_id,image_digest,revision,status
    from customer_runner_registrations where profile_id=? and status='active'
      and (select max(version) from schema_migrations)=${head}`)
    .bind(host.profileId).first<EnrollmentRow>();
  if (!row || row.host_option_id !== host.hostOptionId ||
    row.scope_kind !== (host.registrationScope ?? "workspace") ||
    row.owner_account_id !== host.target.ownerAccountId ||
    row.workspace_id !== host.target.workspaceId ||
    row.connection_id !== host.target.connectionId ||
    row.connection_revision !== current.published.expectedConnectionRevision ||
    row.executor_id !== host.target.executorId || row.image_digest !== host.target.imageDigest) return;
  return project(row, host, true);
}

/** Dormant, preconfigured host becomes discoverable only after exact D1 enrollment. */
export function withD1CustomerRunnerEnrollment(
  db: D1Database, hostOption: D1CustomerRunnerHostOption, registration: D1RunnerRegistration,
): D1RunnerRegistration {
  const target = hostOption.target;
  if (registration.target.connectionId !== target.connectionId ||
    registration.target.ownerAccountId !== target.ownerAccountId ||
    registration.target.workspaceId !== target.workspaceId ||
    registration.target.executorId !== target.executorId ||
    registration.target.imageDigest !== target.imageDigest) unavailable();
  const prior = registration.host.availabilityVerifier;
  return { ...registration, trustedProfileId: hostOption.profileId,
    host: { ...registration.host, enrollmentOptionId: hostOption.hostOptionId,
    destinationLabel: hostOption.destinationLabel,
    async availabilityVerifier() {
      if (!await currentD1CustomerRunnerEnrollment(db, hostOption)) return false;
      return prior ? await prior().catch(() => false) === true : true;
    },
  } };
}
