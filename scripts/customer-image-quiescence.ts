import type { CustomerCloudflareRunnerEnvPin } from "../worker/src/customer_runner_env.ts";
import { runFailureMayAffectRuntime } from "../contract/runs.ts";

type Get = (path: string, sql?: { sql: string; params: unknown[] }) => Promise<unknown>;
type Row = Record<string, unknown>;

function refuse(reason: string): never {
  throw new Error(`customer_staging_image_${reason}`);
}

function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("read_shape");
  return value as Row;
}

function list(value: unknown): Row[] {
  if (!Array.isArray(value)) refuse("read_shape");
  return value.map(object);
}

async function query(get: Get, db: string, sql: string, params: unknown[] = []): Promise<Row[]> {
  let response: unknown;
  try { response = await get(`/d1/database/${db}/query`, { sql, params }); }
  catch { refuse("read_failed"); }
  const results = list(response);
  if (results.length !== 1 || results[0]?.success !== true) refuse("read_failed");
  return list(results[0].results);
}

const profilePattern = /^oci-[a-f0-9]{64}$/u;
const imagePattern = /^sha256:[a-f0-9]{64}$/u;
const dbPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const settled = new Set(["succeeded", "failed", "cancelled", "expired"]);

/** Read-only fence before changing the private staging customer's image pin.
 * The caller has already verified both account/connection pins and must keep
 * admissions closed across the final read and traffic switch. */
export async function assertCustomerImageQuiescence(
  get: Get, db: string,
  prior: readonly [CustomerCloudflareRunnerEnvPin, CustomerCloudflareRunnerEnvPin],
  next: readonly [CustomerCloudflareRunnerEnvPin, CustomerCloudflareRunnerEnvPin],
  priorRevision?: string,
): Promise<void> {
  if (!dbPattern.test(db) || prior.length !== 2 || next.length !== 2) refuse("pin");
  if (priorRevision !== undefined && !imagePattern.test(priorRevision)) refuse("pin");
  const pins = [...prior, ...next];
  if (pins.some(p => !profilePattern.test(p.profileId) || !imagePattern.test(p.imageDigest) ||
      !p.ownerAccountId || !p.workspaceId || !p.connectionId || !p.executorId ||
      p.kind !== "cloudflare" || p.launchAuthority !== "private-container-host-v1") ||
    new Set(pins.map(p => p.profileId)).size !== 4 ||
    pins.some(p => p.ownerAccountId !== prior[0].ownerAccountId ||
      p.workspaceId !== prior[0].workspaceId || p.connectionId !== prior[0].connectionId ||
      p.accountId !== prior[0].accountId || p.imageName !== prior[0].imageName ||
      p.instance !== prior[0].instance || p.serviceBindingName !== prior[0].serviceBindingName) ||
    prior[0].registrationScope !== undefined || prior[1].registrationScope !== "account" ||
    prior[0].imageDigest !== prior[1].imageDigest || next[0].imageDigest !== next[1].imageDigest ||
    prior[0].imageDigest === next[0].imageDigest ||
    prior[0].executorId !== next[0].executorId || prior[1].executorId !== next[1].executorId ||
    prior[0].registrationScope !== next[0].registrationScope ||
    prior[1].registrationScope !== next[1].registrationScope) refuse("pin");

  // v85 only adds the Capsule owner inventory index. Neither version changes
  // these registration/approval rows; reject every other layout.
  const migration = await query(get, db, "select max(version) as version from schema_migrations");
  if (migration.length !== 1 || (migration[0]?.version !== 84 && migration[0]?.version !== 85)) refuse("schema");

  const profiles = pins.map(p => p.profileId);
  const registrations = await query(get, db, `select id,profile_id,owner_account_id,workspace_id,
      connection_id,connection_revision,host_option_id,executor_id,image_digest,scope_kind,status
    from customer_runner_registrations where profile_id in (?,?,?,?)`, profiles);
  const registrationById = new Map<string, Row>();
  let historicalWorkspaceRegistration = false;
  for (const registration of registrations) {
    const index = profiles.indexOf(registration.profile_id as string);
    if (index < 0) refuse("registration_shape");
    if (index >= 2) refuse("next_used");
    const pin = pins[index]!;
    if (typeof registration.id !== "string" || !registration.id ||
      registrationById.has(registration.id) ||
      registration.owner_account_id !== pin.ownerAccountId ||
      registration.workspace_id !== pin.workspaceId ||
      registration.connection_id !== pin.connectionId ||
      (priorRevision !== undefined && registration.connection_revision !== priorRevision) ||
      registration.host_option_id !== pin.profileId ||
      registration.executor_id !== pin.executorId ||
      registration.image_digest !== pin.imageDigest ||
      registration.scope_kind !== (pin.registrationScope ?? "workspace") ||
      !["active", "retired"].includes(String(registration.status))) refuse("registration_shape");
    registrationById.set(registration.id, registration);
    if (index === 0) historicalWorkspaceRegistration = true;
    if (registration.status === "active") refuse("old_registration");
  }
  if (priorRevision !== undefined && !historicalWorkspaceRegistration) refuse("old_registration_missing");

  // The two pinned profiles may only execute in their pinned Workspace, but
  // look for either profile across Workspaces to catch a broken scope fence.
  // Do not return unrelated customers' Run histories to this process.
  const runs = await query(get, db, `select r.id,r.space_id,r.status,
      json_valid(r.run_json) as valid_json,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.id') end as json_id,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.status') end as json_status,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.workspaceId') end as json_workspace,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.runnerProfileId') end as profile_id,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.runnerAssignment.runnerProfileId') end as assigned_profile,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.errorCode') end as error_code,
      case when json_valid(r.run_json) then json_extract(r.run_json,'$.finishedAt') end as finished_at
    from runs r where (r.space_id=? and
      (case when json_valid(r.run_json) then json_type(r.run_json) else 'invalid' end)<>'object')
      or (case when json_valid(r.run_json) then
        json_extract(r.run_json,'$.runnerProfileId') in (?,?,?,?) or
        json_extract(r.run_json,'$.runnerAssignment.runnerProfileId') in (?,?,?,?)
        else 0 end)`, [prior[0].workspaceId, ...profiles, ...profiles]);
  const runById = new Map<string, Row>();
  for (const run of runs) {
    if (run.valid_json !== 1 || typeof run.id !== "string" ||
      run.id !== run.json_id || run.status !== run.json_status ||
      run.space_id !== run.json_workspace || run.space_id !== prior[0].workspaceId ||
      runById.has(run.id)) refuse("run_shape");
    runById.set(run.id, run);
    const index = profiles.indexOf(run.profile_id as string);
    const assigned = profiles.indexOf(run.assigned_profile as string);
    if (index < 0 && assigned < 0) continue;
    if (run.profile_id !== run.assigned_profile && assigned >= 0) refuse("run_shape");
    if (index >= 2 || assigned >= 2) refuse("next_used");
    if (!settled.has(String(run.status))) refuse("old_run");
    if (typeof run.finished_at !== "string" || !Number.isFinite(Date.parse(run.finished_at)))
      refuse("old_run");
    if (runFailureMayAffectRuntime({ errorCode: run.error_code as string | undefined }))
      refuse("old_recovery");
  }

  const approvals = await query(get, db, `select profile_id,run_id,registration_id,
      json_valid(invocation_json) as valid_json,
      case when json_valid(invocation_json) then json_extract(invocation_json,'$.profileId') end as json_profile,
      case when json_valid(invocation_json) then json_extract(invocation_json,'$.runId') end as json_run
    from customer_runner_task_approvals where profile_id in (?,?,?,?)`, profiles);
  const approvalRunIds = new Set<string>();
  for (const approval of approvals) {
    const index = profiles.indexOf(approval.profile_id as string);
    if (index >= 2) refuse("next_used");
    if (index < 0 || approval.valid_json !== 1 ||
      approval.json_profile !== approval.profile_id || approval.json_run !== approval.run_id ||
      !registrationById.has(approval.registration_id as string) ||
      registrationById.get(approval.registration_id as string)?.profile_id !== approval.profile_id)
      refuse("approval_shape");
    const run = runById.get(approval.run_id as string);
    if (!run || run.profile_id !== approval.profile_id || !settled.has(String(run.status)))
      refuse("old_approval");
    approvalRunIds.add(approval.run_id as string);
  }

  // A claim has no profile column: its run and approval provide that scope.
  const launches = await query(get, db, `select l.run_id,a.profile_id
    from connection_runner_launches l
    join runs r on r.id=l.run_id and r.space_id=?
    left join customer_runner_task_approvals a on a.run_id=l.run_id
    where a.profile_id in (?,?,?,?) or
      (case when json_valid(r.run_json) then
        json_extract(r.run_json,'$.runnerProfileId') in (?,?,?,?) or
        json_extract(r.run_json,'$.runnerAssignment.runnerProfileId') in (?,?,?,?)
        else 0 end)`, [prior[0].workspaceId, ...profiles, ...profiles, ...profiles]);
  for (const launch of launches) {
    const run = runById.get(launch.run_id as string);
    if (!run) refuse("launch_shape");
    const index = profiles.indexOf(run.profile_id as string);
    const approvalIndex = profiles.indexOf(launch.profile_id as string);
    if (index < 0 && approvalIndex < 0) continue;
    if (index >= 2 || approvalIndex >= 2) refuse("next_used");
    if (index < 0 || index !== approvalIndex || !approvalRunIds.has(launch.run_id as string) ||
      !settled.has(String(run.status))) refuse("old_launch");
  }
}
