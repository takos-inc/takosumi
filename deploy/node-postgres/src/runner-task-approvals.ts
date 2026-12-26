import type { DatabaseSync } from "node:sqlite";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { ApprovedTask } from "./runner-task-host.ts";
import { sourceTaskPhase, type RunnerTaskPhase } from "../../shared/runner-task-protocol.ts";

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const profilePattern = /^oci-[a-f0-9]{64}$/;
const runIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const approvalIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const invocationKeys = [
  "capsuleId",
  "connectionId",
  "connectionRevision",
  "executorId",
  "imageDigest",
  "ownerAccountId",
  "phase",
  "planRunId",
  "profileId",
  "requestedBy",
  "runId",
  "workspaceId",
] as const;
const sourceKeys = ["sourceId", "sourceUrl", "sourceRef", "sourcePath", "sourceArchiveRef"] as const;
const compatibilityKeys = ["sourceId", "sourceSnapshotId", "sourceArchiveRef", "sourceArchiveDigest",
  "modulePath", "requireProviderMirror"] as const;
const optionalSourceKeys = ["ownershipEpoch", "appManagementEpoch"] as const;
const optionalCompatibilityKeys = ["allowedProviders", "installPlanId", ...optionalSourceKeys] as const;

export type RunnerTaskApprovalStatus = "approved" | "revoked";

export interface RunnerTaskApprovalSummary {
  readonly invocationDigest: string;
  readonly approvalId: string;
  readonly profileId: string;
  readonly imageDigest: string;
  readonly runId: string;
  readonly planRunId: string;
  readonly phase: RunnerTaskPhase;
  readonly status: RunnerTaskApprovalStatus;
  readonly expiresAt: number;
  readonly expired: boolean;
  readonly consumed: boolean;
  readonly consumedAt: number | null;
  readonly taskState: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revokedAt: number | null;
}

export interface RunnerHostEnrollmentRecord {
  readonly profileId: string;
  readonly imageDigest: string;
  readonly status: "active" | "withdrawn";
  readonly updatedAt: number;
}

export interface RunnerTaskApprovalStore {
  enroll(profileId: string, imageDigest: string): RunnerHostEnrollmentRecord;
  withdraw(profileId?: string): RunnerHostEnrollmentRecord | null;
  readEnrollment(): RunnerHostEnrollmentRecord | null;
  isEnrolled(profileId: string, imageDigest: string): boolean;
  approve(input: ApprovedTask): Promise<RunnerTaskApprovalSummary>;
  revoke(invocationDigest: string): {
    readonly invocationDigest: string;
    readonly found: boolean;
    readonly status: "revoked";
  };
  inspect(invocationDigest: string): RunnerTaskApprovalSummary | undefined;
  list(): readonly RunnerTaskApprovalSummary[];
  lookupApproval(
    invocationDigest: string,
    expected?: Readonly<{ profileId: string; imageDigest: string }>,
  ): Promise<ApprovedTask | undefined>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertMatchedId(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || value !== value.trim() || !pattern.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function boundedText(value: unknown, label: string, max = 2048): string {
  if (typeof value !== "string" || !value || value !== value.trim() ||
    value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw new TypeError(`Invalid ${label}`);
  return value;
}

function pinnedEpochs(value: Record<string, unknown>) {
  if ((value.ownershipEpoch === undefined) !== (value.appManagementEpoch === undefined))
    throw new TypeError("Runner ownership epochs must be paired");
  if (value.ownershipEpoch === undefined) return {};
  if (typeof value.ownershipEpoch !== "number" || !Number.isSafeInteger(value.ownershipEpoch) || value.ownershipEpoch < 1 ||
    typeof value.appManagementEpoch !== "number" || !Number.isSafeInteger(value.appManagementEpoch) || value.appManagementEpoch < 0)
    throw new TypeError("Invalid Runner ownership epochs");
  return { ownershipEpoch: value.ownershipEpoch, appManagementEpoch: value.appManagementEpoch };
}

function validateInvocation(value: unknown): ConnectionRunnerInvocation {
  if (!isPlainRecord(value)) throw new TypeError("Invalid runner invocation");
  const keys = Object.keys(value).sort();
  const profileId = value.profileId;
  const imageDigest = value.imageDigest;
  const connectionRevision = value.connectionRevision;
  const phase = value.phase;
  if (typeof profileId !== "string" || !profilePattern.test(profileId)) {
    throw new TypeError("Invalid runner invocation profileId");
  }
  if (typeof imageDigest !== "string" || !digestPattern.test(imageDigest)) {
    throw new TypeError("Invalid runner invocation imageDigest");
  }
  if (typeof connectionRevision !== "string" || !digestPattern.test(connectionRevision)) {
    throw new TypeError("Invalid runner invocation connectionRevision");
  }
  if (phase !== "plan" && phase !== "apply" && phase !== "destroy" &&
      phase !== "source_sync" && phase !== "compatibility_check") {
    throw new TypeError("Invalid runner invocation phase");
  }
  const required: readonly string[] = [...invocationKeys,
    ...(phase === "source_sync" ? sourceKeys : phase === "compatibility_check" ? compatibilityKeys : [])];
  const optional: readonly string[] = phase === "source_sync" ? optionalSourceKeys :
    phase === "compatibility_check" ? optionalCompatibilityKeys : [];
  if (required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) &&
      !optional.includes(key))) {
    throw new TypeError("Runner invocation keys must match the closed phase schema");
  }
  const runId = assertMatchedId(value.runId, runIdPattern, "runId");
  const planRunId = assertMatchedId(value.planRunId, runIdPattern, "planRunId");
  if (["plan", "source_sync", "compatibility_check"].includes(phase) !== (runId === planRunId)) {
    throw new TypeError("Runner invocation phase conflicts with runId/planRunId");
  }
  const source = phase === "source_sync" ? {
    sourceId: assertMatchedId(value.sourceId, identifierPattern, "sourceId"),
    sourceUrl: boundedText(value.sourceUrl, "sourceUrl"),
    sourceRef: boundedText(value.sourceRef, "sourceRef", 512),
    sourcePath: boundedText(value.sourcePath, "sourcePath", 1024),
    sourceArchiveRef: boundedText(value.sourceArchiveRef, "sourceArchiveRef"),
    ...pinnedEpochs(value),
  } : {};
  const compatibility = phase === "compatibility_check" ? {
    sourceId: assertMatchedId(value.sourceId, identifierPattern, "sourceId"),
    sourceSnapshotId: assertMatchedId(value.sourceSnapshotId, identifierPattern, "sourceSnapshotId"),
    sourceArchiveRef: boundedText(value.sourceArchiveRef, "sourceArchiveRef"),
    sourceArchiveDigest: assertMatchedId(value.sourceArchiveDigest, digestPattern, "sourceArchiveDigest"),
    modulePath: boundedText(value.modulePath, "modulePath", 1024),
    requireProviderMirror: value.requireProviderMirror === true,
    ...(value.allowedProviders !== undefined ? { allowedProviders: value.allowedProviders } : {}),
    ...(value.installPlanId !== undefined
      ? { installPlanId: assertMatchedId(value.installPlanId, identifierPattern, "installPlanId") } : {}),
    ...pinnedEpochs(value),
  } : {};
  if (phase === "compatibility_check" &&
      (typeof value.requireProviderMirror !== "boolean" ||
        (value.installPlanId === undefined) === (value.ownershipEpoch === undefined) ||
        (value.allowedProviders !== undefined &&
          (!Array.isArray(value.allowedProviders) || value.allowedProviders.length > 128 ||
            value.allowedProviders.some(item => typeof item !== "string" || !item) ||
            JSON.stringify(value.allowedProviders) !== JSON.stringify([...new Set(value.allowedProviders)].sort())))))
    throw new TypeError("Invalid compatibility execution identity");
  return Object.freeze({
    capsuleId: assertMatchedId(value.capsuleId, identifierPattern, "capsuleId"),
    connectionId: assertMatchedId(value.connectionId, identifierPattern, "connectionId"),
    connectionRevision,
    executorId: assertMatchedId(value.executorId, identifierPattern, "executorId"),
    imageDigest,
    ownerAccountId: assertMatchedId(value.ownerAccountId, identifierPattern, "ownerAccountId"),
    phase,
    planRunId,
    profileId,
    requestedBy: assertMatchedId(value.requestedBy, identifierPattern, "requestedBy"),
    runId,
    workspaceId: assertMatchedId(value.workspaceId, identifierPattern, "workspaceId"),
    ...source,
    ...compatibility,
  });
}

function validateApproval(value: unknown, nowMs: number) {
  if (!isPlainRecord(value)) throw new TypeError("Invalid launch approval");
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "approvalId,executionApproved,expiresAt,spendingApproved") {
    throw new TypeError("Launch approval keys must match the closed schema");
  }
  if (value.executionApproved !== true || value.spendingApproved !== true) {
    throw new TypeError("Launch approval requires both execution and spending approval");
  }
  if (typeof value.approvalId !== "string" || !approvalIdPattern.test(value.approvalId)) {
    throw new TypeError("Invalid launch approvalId");
  }
  if (typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= nowMs) {
    throw new TypeError("Launch approval expiresAt must be a future timestamp");
  }
  return Object.freeze({
    executionApproved: true as const,
    spendingApproved: true as const,
    approvalId: value.approvalId,
    expiresAt: value.expiresAt,
  });
}

function withImmediateTransaction<T>(database: DatabaseSync, fn: () => T): T {
  database.exec("begin immediate");
  try {
    const result = fn();
    database.exec("commit");
    return result;
  } catch (error) {
    try {
      database.exec("rollback");
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

function hasRunnerTasksTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("select name from sqlite_master where type='table' and name='runner_tasks'")
    .get();
  return row?.name === "runner_tasks";
}

function readTaskState(db: DatabaseSync, invocationDigest: string): string | null {
  if (!hasRunnerTasksTable(db)) return null;
  const row = db
    .prepare("select state from runner_tasks where invocation=?")
    .get(invocationDigest);
  return typeof row?.state === "string" ? row.state : null;
}

function isConsumedTaskState(state: string | null): boolean {
  return state !== null && state !== "starting" && state !== "ready";
}

function ensureConsumptionTriggers(db: DatabaseSync): void {
  if (!hasRunnerTasksTable(db)) return;
  db.exec(`
    create trigger if not exists runner_tasks_mark_approval_consumed_update
    after update of state on runner_tasks
    when new.state not in ('starting', 'ready')
    begin
      update runner_task_approvals
        set consumed_at = coalesce(consumed_at, cast(strftime('%s', 'now') as integer) * 1000),
            updated_at = cast(strftime('%s', 'now') as integer) * 1000
      where invocation_digest = new.invocation;
    end;
    create trigger if not exists runner_tasks_mark_approval_consumed_insert
    after insert on runner_tasks
    when new.state not in ('starting', 'ready')
    begin
      update runner_task_approvals
        set consumed_at = coalesce(consumed_at, cast(strftime('%s', 'now') as integer) * 1000),
            updated_at = cast(strftime('%s', 'now') as integer) * 1000
      where invocation_digest = new.invocation;
    end;
    create trigger if not exists runner_tasks_mark_approval_consumed_delete
    after delete on runner_tasks
    begin
      update runner_task_approvals
        set consumed_at = coalesce(consumed_at, cast(strftime('%s', 'now') as integer) * 1000),
            updated_at = cast(strftime('%s', 'now') as integer) * 1000
      where invocation_digest = old.invocation;
    end;
  `);
}

function toSummary(
  row: Record<string, unknown>,
  taskState: string | null,
  nowMs: number,
): RunnerTaskApprovalSummary {
  const expiresAt = Number(row.expires_at);
  const consumedAt = typeof row.consumed_at === "number" ? row.consumed_at : null;
  return Object.freeze({
    invocationDigest: String(row.invocation_digest),
    approvalId: String(row.approval_id),
    profileId: String(row.profile_id),
    imageDigest: String(row.image_digest),
    runId: String(row.run_id),
    planRunId: String(row.plan_run_id),
    phase: row.phase as RunnerTaskPhase,
    status: row.status as RunnerTaskApprovalStatus,
    expiresAt,
    expired: expiresAt <= nowMs,
    consumed: consumedAt !== null || isConsumedTaskState(taskState),
    consumedAt,
    taskState,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    revokedAt: typeof row.revoked_at === "number" ? row.revoked_at : null,
  });
}

export function initializeRunnerTaskApprovalStore(db: DatabaseSync): void {
  db.exec(`
    create table if not exists runner_host_enrollment (
      singleton integer primary key check (singleton = 1),
      profile_id text not null,
      image_digest text not null,
      status text not null check (status in ('active', 'withdrawn')),
      updated_at integer not null
    );
    create table if not exists runner_task_approvals (
      invocation_digest text primary key,
      approval_id text not null unique,
      profile_id text not null,
      image_digest text not null,
      run_id text not null,
      plan_run_id text not null,
      phase text not null,
      expires_at integer not null,
      invocation_json text not null,
      status text not null check (status in ('approved', 'revoked')),
      created_at integer not null,
      updated_at integer not null,
      revoked_at integer,
      consumed_at integer
    );
  `);
  const columns = db
    .prepare("pragma table_info(runner_task_approvals)")
    .all() as { name?: string }[];
  if (!columns.some((col) => col.name === "consumed_at")) {
    db.exec("alter table runner_task_approvals add column consumed_at integer");
  }
  ensureConsumptionTriggers(db);
}

/**
 * Durable local SQLite store for task-owner launch approvals and live host
 * enrollment. Never receives credentials, OpenTofu State, or private keys.
 * Once a task transitions past `ready` (dispatched/answered/retiring/removed),
 * `consumed_at` is durably stamped on `runner_task_approvals` so the approval
 * cannot be revived even across restarts or `runner_tasks` cleanup.
 */
export function createRunnerTaskApprovalStore(
  database: DatabaseSync,
  options?: Readonly<{ readonly now?: () => number }>,
): RunnerTaskApprovalStore {
  const now = options?.now ?? Date.now;
  initializeRunnerTaskApprovalStore(database);

  const readEnrollmentRow = () =>
    database
      .prepare("select profile_id, image_digest, status, updated_at from runner_host_enrollment where singleton=1")
      .get() as Record<string, unknown> | undefined;

  const readApprovalRow = (invocationDigest: string) =>
    database
      .prepare(`select invocation_digest, approval_id, profile_id, image_digest, run_id, plan_run_id,
        phase, expires_at, invocation_json, status, created_at, updated_at, revoked_at, consumed_at
        from runner_task_approvals where invocation_digest=?`)
      .get(invocationDigest) as Record<string, unknown> | undefined;

  const markConsumed = (invocationDigest: string, stamp: number) => {
    database
      .prepare(`update runner_task_approvals
        set consumed_at=coalesce(consumed_at, ?), updated_at=?
        where invocation_digest=? and consumed_at is null`)
      .run(stamp, stamp, invocationDigest);
  };

  function readEnrollment(): RunnerHostEnrollmentRecord | null {
    const row = readEnrollmentRow();
    if (!row) return null;
    if (
      typeof row.profile_id !== "string" ||
      typeof row.image_digest !== "string" ||
      (row.status !== "active" && row.status !== "withdrawn") ||
      typeof row.updated_at !== "number"
    ) {
      return null;
    }
    return Object.freeze({
      profileId: row.profile_id,
      imageDigest: row.image_digest,
      status: row.status,
      updatedAt: row.updated_at,
    });
  }

  return Object.freeze({
    enroll(profileId: string, imageDigest: string): RunnerHostEnrollmentRecord {
      if (!profilePattern.test(profileId) || !digestPattern.test(imageDigest)) {
        throw new TypeError("Invalid runner host enrollment pin");
      }
      return withImmediateTransaction(database, () => {
        const existing = readEnrollment();
        if (
          existing &&
          (existing.profileId !== profileId || existing.imageDigest !== imageDigest) &&
          hasRunnerTasksTable(database)
        ) {
          const active = database
            .prepare("select count(*) as count from runner_tasks where state!='removed'")
            .get() as { count?: number } | undefined;
          if ((active?.count ?? 0) > 0) {
            throw new Error("Cannot change runner enrollment while unremoved tasks exist");
          }
        }
        const stamp = now();
        if (existing && (existing.status === "withdrawn" ||
            existing.profileId !== profileId || existing.imageDigest !== imageDigest)) {
          database.prepare(`update runner_task_approvals set status='revoked',
            revoked_at=coalesce(revoked_at, ?), updated_at=?
            where status='approved' and consumed_at is null`).run(stamp, stamp);
        }
        database
          .prepare(`insert into runner_host_enrollment(singleton, profile_id, image_digest, status, updated_at)
            values(1, ?, ?, 'active', ?)
            on conflict(singleton) do update set
              profile_id=excluded.profile_id,
              image_digest=excluded.image_digest,
              status='active',
              updated_at=excluded.updated_at`)
          .run(profileId, imageDigest, stamp);
        return Object.freeze({ profileId, imageDigest, status: "active", updatedAt: stamp });
      });
    },

    withdraw(profileId?: string): RunnerHostEnrollmentRecord | null {
      return withImmediateTransaction(database, () => {
        const existing = readEnrollment();
        if (!existing) return null;
        if (profileId !== undefined && existing.profileId !== profileId) {
          throw new Error("Enrollment profileId mismatch");
        }
        const stamp = now();
        database.prepare(`update runner_task_approvals set status='revoked',
          revoked_at=coalesce(revoked_at, ?), updated_at=?
          where status='approved' and consumed_at is null`).run(stamp, stamp);
        database
          .prepare("update runner_host_enrollment set status='withdrawn', updated_at=? where singleton=1")
          .run(stamp);
        return Object.freeze({
          profileId: existing.profileId,
          imageDigest: existing.imageDigest,
          status: "withdrawn",
          updatedAt: stamp,
        });
      });
    },

    readEnrollment,

    isEnrolled(profileId: string, imageDigest: string): boolean {
      const current = readEnrollment();
      return (
        current !== null &&
        current.status === "active" &&
        current.profileId === profileId &&
        current.imageDigest === imageDigest
      );
    },

    async approve(input: ApprovedTask): Promise<RunnerTaskApprovalSummary> {
      const invocation = validateInvocation(input?.invocation);
      const approval = validateApproval(input?.approval, now());
      const invocationDigest = await stableJsonDigest(invocation);
      return withImmediateTransaction(database, () => {
        const stamp = now();
        if (approval.expiresAt <= stamp) {
          throw new TypeError("Launch approval expiresAt must be a future timestamp");
        }
        if (readTaskState(database, invocationDigest) !== null) {
          throw new Error("Runner invocation was already opened or consumed");
        }
        const inserted = database
          .prepare(`insert into runner_task_approvals(
              invocation_digest, approval_id, profile_id, image_digest, run_id, plan_run_id,
              phase, expires_at, invocation_json, status, created_at, updated_at, revoked_at, consumed_at
            ) values(?,?,?,?,?,?,?,?,?,'approved',?,?,null,null)
            on conflict do nothing returning invocation_digest`)
          .get(
            invocationDigest,
            approval.approvalId,
            invocation.profileId,
            invocation.imageDigest,
            invocation.runId,
            invocation.planRunId,
            invocation.phase,
            approval.expiresAt,
            JSON.stringify(invocation),
            stamp,
            stamp,
          );
        if (!inserted) {
          throw new Error("Runner approval already exists for this invocation or approvalId");
        }
        const row = readApprovalRow(invocationDigest);
        if (!row) throw new Error("Failed to read persisted runner approval");
        return toSummary(row, readTaskState(database, invocationDigest), stamp);
      });
    },

    revoke(invocationDigest: string) {
      if (!digestPattern.test(invocationDigest)) {
        throw new TypeError("Invalid invocationDigest");
      }
      const stamp = now();
      const updated = database
        .prepare(`update runner_task_approvals
          set status='revoked', revoked_at=coalesce(revoked_at, ?), updated_at=?
          where invocation_digest=? returning invocation_digest`)
        .get(stamp, stamp, invocationDigest);
      return Object.freeze({
        invocationDigest,
        found: updated !== undefined,
        status: "revoked" as const,
      });
    },

    inspect(invocationDigest: string): RunnerTaskApprovalSummary | undefined {
      if (!digestPattern.test(invocationDigest)) {
        throw new TypeError("Invalid invocationDigest");
      }
      const stamp = now();
      let row = readApprovalRow(invocationDigest);
      if (!row) return undefined;
      const taskState = readTaskState(database, invocationDigest);
      if (row.consumed_at === null && isConsumedTaskState(taskState)) {
        markConsumed(invocationDigest, stamp);
        row = readApprovalRow(invocationDigest) ?? row;
      }
      return toSummary(row, taskState, stamp);
    },

    list(): readonly RunnerTaskApprovalSummary[] {
      const stamp = now();
      const rows = database
        .prepare(`select invocation_digest, approval_id, profile_id, image_digest, run_id, plan_run_id,
          phase, expires_at, invocation_json, status, created_at, updated_at, revoked_at, consumed_at
          from runner_task_approvals order by created_at desc, invocation_digest asc`)
        .all() as Record<string, unknown>[];
      return Object.freeze(
        rows.map((row) => {
          const digest = String(row.invocation_digest);
          const taskState = readTaskState(database, digest);
          if (row.consumed_at === null && isConsumedTaskState(taskState)) {
            markConsumed(digest, stamp);
            return toSummary({ ...row, consumed_at: stamp }, taskState, stamp);
          }
          return toSummary(row, taskState, stamp);
        }),
      );
    },

    async lookupApproval(
      invocationDigest: string,
      expected?: Readonly<{ profileId: string; imageDigest: string }>,
    ): Promise<ApprovedTask | undefined> {
      if (!digestPattern.test(invocationDigest)) return undefined;
      const stamp = now();
      const row = readApprovalRow(invocationDigest);
      if (!row || row.status !== "approved") return undefined;
      if (typeof row.consumed_at === "number") return undefined;
      const expiresAt = Number(row.expires_at);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= stamp) return undefined;
      if (
        expected &&
        (row.profile_id !== expected.profileId || row.image_digest !== expected.imageDigest)
      ) {
        return undefined;
      }
      // Once the host has dispatched or retired this invocation, durably mark
      // consumed_at so the approval cannot be re-authorized even if runner_tasks is pruned.
      const taskState = readTaskState(database, invocationDigest);
      if (isConsumedTaskState(taskState)) {
        markConsumed(invocationDigest, stamp);
        return undefined;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.invocation_json));
      } catch {
        return undefined;
      }
      let invocation: ConnectionRunnerInvocation;
      try {
        invocation = validateInvocation(parsed);
      } catch {
        return undefined;
      }
      if (
        invocation.profileId !== row.profile_id ||
        invocation.imageDigest !== row.image_digest ||
        invocation.runId !== row.run_id ||
        invocation.planRunId !== row.plan_run_id ||
        invocation.phase !== row.phase ||
        (await stableJsonDigest(invocation)) !== invocationDigest
      ) {
        return undefined;
      }
      const approvalId = String(row.approval_id);
      if (!approvalIdPattern.test(approvalId)) return undefined;
      return Object.freeze({
        invocation,
        approval: Object.freeze({
          executionApproved: true as const,
          spendingApproved: true as const,
          approvalId,
          expiresAt,
        }),
      });
    },
  });
}
