import type { CompatibilityCheckOwner, OwnedCompatibilityCheck } from "../../core/domains/sources/mod.ts";
import type { CapsuleSourceFile } from "../../core/domains/sources/capsule_compatibility.ts";
import type { OpenTofuRunnerExecutorRegistry } from "../../core/domains/deploy-control/mod.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import type { CloudflareWorkerEnv, D1Database } from "./bindings.ts";
import { RUNNER_ARTIFACT_LIMIT_DEFAULTS, type ContainerHostContext } from "./connection_run_relay.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";

interface Inspection {
  readonly runId: string;
  readonly workspaceId: string;
  readonly sourceSnapshotId: string;
  readonly leaseToken: string;
}
type Store = Pick<OpenTofuControlStore, "getCompatibilityCheckRun" | "getRunnerProfile" | "getSourceSnapshot">;
type Claim = () => Promise<void>;
export type InspectionStorage = Pick<ContainerHostContext["storage"], "put"> &
  Partial<Pick<ContainerHostContext["storage"], "transaction" | "sync">>;
type OwnerRead = (input: Inspection, claim: Claim) => Promise<readonly CapsuleSourceFile[]>;
type CheckStorage = InspectionStorage & {
  get<T = unknown>(key: string): Promise<T | undefined>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number): Promise<void>;
  deleteAlarm?(): Promise<void>;
};
const origin = "https://opentofu-run-owner";
const RECORD_KIND = "takosumi.opentofu-run-owner@v1";
/** Only a Web Worker older than {@link CHECK_START_PATH} still calls this. */
export const INSPECTION_PATH = "/inspect-source";
export const CHECK_START_PATH = "/start-check";
/** Re-entry after a lost execution, and the age below which an execution with
 * an unknown outcome may still belong to a live caller. */
const CHECK_RECOVERY_MS = 60_000;
const CHECK_RETRY_MS = 10_000;
const CHECK_MAX_ATTEMPTS = 20;

function reject(): never { throw new Error("Customer source inspection unavailable"); }

function valid(value: unknown): value is Inspection {
  if (typeof value !== "object" || !value || Array.isArray(value) ||
    Object.keys(value).sort().join() !== "leaseToken,runId,sourceSnapshotId,workspaceId") return false;
  const { runId, workspaceId, sourceSnapshotId, leaseToken } = value as Inspection;
  return typeof runId === "string" && /^ccr_[a-zA-Z0-9_-]{1,120}$/u.test(runId) &&
    typeof workspaceId === "string" && workspaceId.length > 0 && workspaceId.length <= 256 &&
    typeof sourceSnapshotId === "string" && sourceSnapshotId.length > 0 && sourceSnapshotId.length <= 256 &&
    typeof leaseToken === "string" && /^[a-f0-9]{32}$/u.test(leaseToken);
}

function validCheck(value: unknown): value is OwnedCompatibilityCheck {
  if (typeof value !== "object" || !value || Array.isArray(value)) return false;
  const { installConfigId, ...required } = value as OwnedCompatibilityCheck;
  const id = (text: unknown) => typeof text === "string" && text.length > 0 && text.length <= 256;
  return Object.keys(required).sort().join() === "reportId,runId,sourceSnapshotId,workspaceId" &&
    /^ccr_[a-zA-Z0-9_-]{1,120}$/u.test(String(required.runId)) && Object.values(required).every(id) &&
    (!("installConfigId" in value) || id(installConfigId));
}

/** Only identities cross this private binding. The request cannot choose a
 * profile, image, source URI, module, grant, provider policy or credentials,
 * and the caller's life no longer bounds the check. */
export function customerCompatibilityStarter(env: Pick<CloudflareWorkerEnv, "RUN_OWNER">): CompatibilityCheckOwner["start"] {
  return async (check) => {
    const ns = env.RUN_OWNER;
    if (!ns || !validCheck(check)) reject();
    const response = await ns.get(ns.idFromName(check.runId)).fetch(new Request(origin + CHECK_START_PATH, {
      method: "POST", redirect: "manual", headers: { "content-type": "application/json" },
      body: JSON.stringify(check),
    }));
    await response.body?.cancel().catch(() => {});
    if (response.status !== 202) reject();
  };
}

/** RunOwner only. The existing customer executor performs its own live
 * enrollment, ownership, spending approval and single-use launch checks. */
export function bindOwnedCompatibility(
  db: D1Database, store: Store, executors: OpenTofuRunnerExecutorRegistry | undefined,
): OwnerRead {
  return async (input, claim) => {
    if (!valid(input)) reject();
    const { runId, workspaceId, sourceSnapshotId, leaseToken } = input;
    const physical = await storedOwnerDatabase(db).prepare(`select heartbeat_at from runs
      where id=? and space_id=? and type='compatibility_check' and status='running'
        and lease_token=? and json_extract(run_json,'$.sourceSnapshotId')=?`)
      .bind(runId, workspaceId, leaseToken, sourceSnapshotId).first<{ heartbeat_at: number }>();
    if (!physical || !Number.isSafeInteger(physical.heartbeat_at) ||
      !(physical.heartbeat_at + RUN_HEARTBEAT_STALE_MS > Date.now())) reject();
    const run = await store.getCompatibilityCheckRun(runId);
    if (!run || run.id !== runId || run.workspaceId !== workspaceId || run.sourceSnapshotId !== sourceSnapshotId ||
      run.type !== "compatibility_check" || run.status !== "running" || run.heartbeatAt !== physical.heartbeat_at ||
      !run.startedAt || !run.runnerProfileId || !run.sourceId || !run.ownerCapsuleId || !run.actorAccountId ||
      !run.modulePath || !run.sourceArchiveRef || typeof run.requireProviderMirror !== "boolean") reject();
    const deadlineAt = Math.min(Date.parse(run.startedAt) + 15 * 60_000, physical.heartbeat_at + RUN_HEARTBEAT_STALE_MS);
    const [profile, snapshot] = await Promise.all([
      store.getRunnerProfile(run.runnerProfileId), store.getSourceSnapshot(sourceSnapshotId),
    ]);
    if (!profile || profile.id !== run.runnerProfileId || profile.lifecycle.state !== "active" ||
      profile.availability.state !== "available" || !snapshot || snapshot.id !== sourceSnapshotId ||
      snapshot.workspaceId !== workspaceId || snapshot.sourceId !== run.sourceId ||
      snapshot.archiveRef !== run.sourceArchiveRef || !snapshot.archiveDigest || !(deadlineAt > Date.now())) reject();
    const runner = executors?.get(profile.executorId);
    if (runner?.computeProvider !== "customer" || !runner.readCapsuleSourceFiles) reject();
    await claim();
    return runner.readCapsuleSourceFiles({
      runId, workspaceId, sourceId: run.sourceId, sourceSnapshot: snapshot,
      runnerProfile: profile, runnerProfileId: profile.id, ownerCapsuleId: run.ownerCapsuleId,
      actorAccountId: run.actorAccountId, sourceArchiveRef: run.sourceArchiveRef, modulePath: run.modulePath,
      ...(run.installPlanId ? { installPlanId: run.installPlanId } : {}),
      ...(run.ownershipEpoch !== undefined ? { ownershipEpoch: run.ownershipEpoch } : {}),
      ...(run.appManagementEpoch !== undefined ? { appManagementEpoch: run.appManagementEpoch } : {}),
      ...(run.requireProviderMirror ? { requireProviderMirror: true } : {}),
      ...(run.allowedProviders !== undefined ? { allowedProviders: run.allowedProviders } : {}),
    }, { runLease: { runId, leaseToken }, deadlineAt });
  };
}

/** Settle one admitted check. `claim` marks the single launch; without it the
 * earlier outcome is unknown and the check only becomes a recorded failure. */
export type OwnedCheckSettle = (check: OwnedCompatibilityCheck, claim?: Claim) => Promise<void>;
export interface OwnedCheckService {
  readonly settleOwnedCheck: OwnedCheckSettle;
  /** When the still running check was admitted; undefined once it settled. */
  readonly ownedCheckAdmittedAt: (check: OwnedCompatibilityCheck) => Promise<number | undefined>;
}

/** The lease is read from the ledger for each use. It never crosses the
 * binding and is never written to the object. */
export function bindOwnedCheck(db: D1Database, read: OwnerRead, settle: (
  check: OwnedCompatibilityCheck, leaseToken: string, readFiles?: () => ReturnType<OwnerRead>,
) => Promise<void>): OwnedCheckService {
  const admitted = (check: OwnedCompatibilityCheck) => storedOwnerDatabase(db).prepare(
    `select lease_token, heartbeat_at from runs where id=? and space_id=? and type='compatibility_check'
      and status='running' and json_extract(run_json,'$.sourceSnapshotId')=?`)
    .bind(check.runId, check.workspaceId, check.sourceSnapshotId)
    .first<{ lease_token: string | null; heartbeat_at: number | null }>();
  return {
    ownedCheckAdmittedAt: async (check) => {
      const row = await admitted(check);
      return row ? row.heartbeat_at ?? 0 : undefined;
    },
    settleOwnedCheck: async (check, claim) => {
      const row = await admitted(check);
      if (!row) return;
      const leaseToken = row.lease_token;
      if (!leaseToken) reject();
      const { runId, workspaceId, sourceSnapshotId } = check;
      await settle(check, leaseToken, claim
        ? () => read({ runId, workspaceId, sourceSnapshotId, leaseToken }, claim) : undefined);
    },
  };
}

interface CheckRecord {
  readonly kind: typeof RECORD_KIND;
  readonly action: "compatibility_check";
  readonly workspaceId: string;
  readonly runId: string;
  /** `scheduled` is the only state from which a launch may happen. */
  readonly status: "scheduled" | "running" | "closed";
  /** Absent on a record written by {@link inspectOnRunOwner}. */
  readonly check?: OwnedCompatibilityCheck;
  readonly attempts?: number;
}

function checkRecord(value: unknown): CheckRecord | undefined {
  const record = value as CheckRecord | undefined;
  return record?.kind === RECORD_KIND && record.action === "compatibility_check" ? record : undefined;
}

/** Accept identities and return. The alarm carries the work, so neither a
 * disconnect nor the Web Worker's lifetime can cut it off. */
export async function startCheckOnRunOwner(
  request: Request,
  env: Pick<CloudflareWorkerEnv, "RUN_OWNER">,
  state: { readonly id?: unknown; readonly storage: CheckStorage },
  now: number,
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const storage = state.storage;
  try {
    if (request.method !== "POST" || request.url !== origin + CHECK_START_PATH ||
      request.headers.get("content-type") !== "application/json" || !env.RUN_OWNER || !state.id ||
      !storage.transaction || !storage.sync || !storage.setAlarm || !storage.getAlarm) reject();
    const check: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(
      await readBoundedResponseBytes(new Response(request.body), "runner_response", 2048)));
    if (!validCheck(check) || String(state.id) !== String(env.RUN_OWNER.idFromName(check.runId))) reject();
    await storage.transaction(async (tx) => {
      const current = await tx.get("run");
      const record = checkRecord(current);
      if (current !== undefined && (!record || record.runId !== check.runId ||
        record.workspaceId !== check.workspaceId ||
        (record.check && JSON.stringify(record.check) !== JSON.stringify(check)))) reject();
      // A launch already claimed stays claimed: this only names what to settle.
      if (!record?.check) {
        await tx.put("run", { kind: RECORD_KIND, action: "compatibility_check", workspaceId: check.workspaceId,
          runId: check.runId, status: record?.status ?? "scheduled", check } satisfies CheckRecord);
      }
    });
    if (await storage.getAlarm() === null) await storage.setAlarm(now);
    await storage.sync();
    return Response.json({ accepted: true }, { status: 202, headers });
  } catch {
    return Response.json({ error: "inspection unavailable" }, { status: 409, headers });
  }
}

/**
 * One alarm of a check; false when this object owns another kind of Run.
 * Alarms of one object never overlap, so a record that is already `running`
 * here belongs to an execution that was lost. It is settled, never repeated.
 */
export async function runCheckAlarm(
  storage: CheckStorage, service: () => Promise<OwnedCheckService>, now: () => number,
  recoveryMs = CHECK_RECOVERY_MS,
): Promise<boolean> {
  const record = checkRecord(await storage.get("run"));
  if (!record) return false;
  const check = record.check;
  if (!check || !storage.transaction || !storage.sync || !storage.setAlarm) return true;
  const transaction = storage.transaction.bind(storage);
  const sync = storage.sync.bind(storage);
  const setAlarm = storage.setAlarm.bind(storage);
  try {
    // Survives a reset of this object at any later point.
    await setAlarm(now() + recoveryMs);
    await sync();
    const owner = await service();
    const admittedAt = await owner.ownedCheckAdmittedAt(check);
    if (admittedAt !== undefined) {
      if (record.status === "scheduled") {
        await owner.settleOwnedCheck(check, async () => {
          await transaction(async (tx) => {
            if (checkRecord(await tx.get("run"))?.status !== "scheduled") reject();
            await tx.put("run", { ...record, status: "running" } satisfies CheckRecord);
          });
          await sync();
        });
      } else if (now() - admittedAt < recoveryMs) {
        await setAlarm(admittedAt + recoveryMs);
        return true;
      } else {
        await owner.settleOwnedCheck(check);
      }
    }
    await storage.put("run", { ...record, status: "closed" } satisfies CheckRecord);
    await storage.deleteAlarm?.();
    await sync();
  } catch {
    // The ledger did not confirm an outcome. Retry the bookkeeping only; a
    // claimed launch stays claimed. A later poll can start a new retry series.
    const current = checkRecord(await storage.get("run")) ?? record;
    const attempts = (current.attempts ?? 0) + 1;
    const exhausted = attempts >= CHECK_MAX_ATTEMPTS;
    await storage.put("run", { ...current, attempts: exhausted ? 0 : attempts } satisfies CheckRecord);
    if (exhausted) await storage.deleteAlarm?.();
    else await setAlarm(now() + Math.min(CHECK_RETRY_MS * attempts, recoveryMs));
    await sync();
  }
  return true;
}

// One synchronous, read-only job for a Web Worker that predates the alarm path.
// The original SourcesService owns report settlement. Do not schedule an alarm,
// issue a second launch after a lost response, or persist the lease token or
// source files in this object.
export async function inspectOnRunOwner(
  request: Request,
  env: Pick<CloudflareWorkerEnv, "RUN_OWNER">,
  state: { readonly id?: unknown; readonly storage: InspectionStorage },
  service: () => Promise<{ readonly inspectOwnedSource: OwnerRead }>,
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const storage = state.storage;
  try {
    if (request.method !== "POST" || request.url !== origin + INSPECTION_PATH ||
      request.headers.get("content-type") !== "application/json" || !env.RUN_OWNER ||
      !state.id || typeof storage.transaction !== "function" || typeof storage.sync !== "function") reject();
    const transaction = storage.transaction.bind(storage);
    const sync = storage.sync.bind(storage);
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(
      await readBoundedResponseBytes(new Response(request.body), "runner_response", 2048)));
    if (!valid(input) || String(state.id) !== String(env.RUN_OWNER.idFromName(input.runId))) reject();
    const owner = { kind: RECORD_KIND, action: "compatibility_check",
      workspaceId: input.workspaceId, runId: input.runId };
    let claimed = false;
    try {
      const files = await (await service()).inspectOwnedSource(input, async () => {
        await transaction(async (tx) => {
          if (await tx.get("run") !== undefined) reject();
          await tx.put("run", { ...owner, status: "running" });
        });
        claimed = true;
        await sync();
      });
      if (!claimed) reject();
      return Response.json(files.map(({ path, text }) => ({ path, text })), { headers });
    } finally {
      if (claimed) {
        await storage.put("run", { ...owner, status: "closed" });
        await sync();
      }
    }
  } catch {
    return Response.json({ error: "inspection unavailable" }, { status: 409, headers });
  }
}
