import { CHECK_START_PATH, INSPECTION_PATH, inspectOnRunOwner, runCheckAlarm, startCheckOnRunOwner,
  type InspectionStorage } from "../run_owner_compatibility.ts";
import { runnerBillingWorkspaceAllowed } from "../billing_rpc.ts";
import type { CloudflareWorkerEnv, OpenTofuRunAction } from "../bindings.ts";
import { cachedRunOwnerDeployControlService } from "../deploy_control_seam.ts";
import {
  isRunnerInfrastructureRequeueError,
  OpenTofuControllerError,
} from "../../../core/domains/deploy-control/errors.ts";
import {
  clampRunDeadline,
  RUN_QUOTA_MAX_DURATION_MS_ENV,
  runQuotaConfigFromEnv,
} from "../../../core/domains/deploy-control/run_quota.ts";
import { CapsuleLeaseBusyError } from "../../../core/domains/deploy-control/capsule_lease.ts";
import {
  PollSchedule,
  RetrySchedule,
} from "../../../core/shared/lifecycle/mod.ts";
import { log } from "../../../core/shared/log.ts";
import type {
  InFlightRunStatus,
  RunProgressPhase,
  RunStatus,
} from "takosumi-contract/runs";
import {
  RUN_PROGRESS_PHASE,
  runIsInFlight,
} from "takosumi-contract/runs";

const RUN_OWNER_RECORD_KEY = "run";
const RUN_OWNER_MAX_ATTEMPTS = 3;
const RUN_OWNER_RETRY_BASE_DELAY_MS = 10_000;
const RUN_OWNER_RETRY_MAX_DELAY_MS = 60_000;
const RUN_OWNER_LEASE_BUSY_DELAY_MS = 10_000;
const RUN_OWNER_CONTROLLER_REQUEUE_DELAY_MS = 1_000;
const RUN_OWNER_CONTROLLER_REQUEUE_BASE_DELAY_MS = 5_000;
const RUN_OWNER_CONTROLLER_REQUEUE_MAX_DELAY_MS = 45_000;
const RUN_OWNER_CONTROLLER_REQUEUE_MIN_JITTER_FLOOR_MS = 1_000;
const RUN_OWNER_CONTROLLER_POLL_MAX_DELAY_MS = 60_000;
/**
 * Total budget for waiting on the control ledger to settle after a dispatch.
 * Reaching it is not "the run failed" — it means this owner can no longer
 * observe the run, so it parks loudly and hands the run back to the scheduled
 * repair sweep instead of re-poking the controller forever.
 */
const RUN_OWNER_CONTROLLER_POLL_DEADLINE_MS = 15 * 60 * 1000;

/**
 * How long a run's heartbeat has to be silent before the controller will take
 * the run over from the invocation that was driving it.
 *
 * This is the same window the controller enforces (RUN_HEARTBEAT_STALE_MS); it
 * is duplicated here as a *scheduling* horizon, never as an authority: the
 * controller still decides whether a re-dispatch may take a run over.
 */
const RUN_OWNER_HEARTBEAT_STALE_MS = 10 * 60 * 1000;

/**
 * Margin past the staleness horizon for the owner's own re-entry, so a re-entry
 * lands strictly after the boundary even when the run's last heartbeat was
 * written at the instant this owner dispatched it.
 */
const RUN_OWNER_STALE_REENTRY_MARGIN_MS = 2 * 60 * 1000;

/**
 * A run gets exactly one post-staleness re-entry from this owner.
 *
 * The poll budget below is measured from the first poll, and a blocking
 * apply/plan never reaches a first poll: the dispatch call itself is the whole
 * mutation. A run whose Core invocation died therefore outlives the poll budget
 * with its ledger row still `running` and nobody left to dispatch it. Parking
 * at that point strands the run until the scheduled repair sweep, whose cadence
 * is a separate operational knob. One bounded re-entry, scheduled from the
 * dispatch start and past the heartbeat-staleness boundary, is what lets the
 * controller take that run over — and it is bounded so a run that can never
 * settle still parks instead of poking the controller forever.
 */
const RUN_OWNER_STALE_REENTRY_MAX_ATTEMPTS = 1;

/**
 * Waiting for the controller/ledger is a POLL, not a retry: a run that is still
 * `queued` because the runner pool is full, or a ledger read that timed out, is
 * a normal state and must not burn the dispatch retry budget. It must also not
 * re-arm at a flat 1s forever, which is what an unbounded requeue delay did:
 * every alarm re-dispatched, so a run whose row was missing pinned one Durable
 * Object at 1 Hz with no attempt counter, no ceiling, and no log line.
 */
/** Pending review has its own wake-up and does not consume capacity retries. */
const APPROVAL_WAIT_STATUS = "runner_approval_pending";
/** Synthetic observed-status token for a runner-infrastructure requeue. */
const CONTROLLER_REQUEUE_STATUS = "runner_requeued";
const CAPSULE_LEASE_BUSY_STATUS = "capsule_lease_busy";
const CAPSULE_LEASE_BUSY_REASON = "Capsule lease busy";

const RUN_OWNER_CONTROLLER_POLL = new PollSchedule({
  minDelayMs: RUN_OWNER_CONTROLLER_REQUEUE_DELAY_MS,
  maxDelayMs: RUN_OWNER_CONTROLLER_POLL_MAX_DELAY_MS,
  deadlineMs: RUN_OWNER_CONTROLLER_POLL_DEADLINE_MS,
  jitter: "full",
});
const RUN_OWNER_CAPSULE_LEASE_POLL = new PollSchedule({
  minDelayMs: RUN_OWNER_LEASE_BUSY_DELAY_MS,
  maxDelayMs: RUN_OWNER_CONTROLLER_POLL_MAX_DELAY_MS,
  deadlineMs: RUN_OWNER_CONTROLLER_POLL_DEADLINE_MS,
  jitter: "equal",
});
// This is the recovery window for a RunOwner DO that resets after the
// controller already put the run ledger back to queued. Normal long dispatches
// stay serialized by the same DO event, so a shorter alarm mainly reduces the
// user-visible stall after runner infrastructure resets.
const RUN_OWNER_RUNNING_STALE_MS = 90 * 1000;

/**
 * Cloudflare's documented wall-time limit for one Durable Object alarm
 * invocation. The alarm below awaits the whole controller dispatch, so this is
 * the hard ceiling of every Run this owner drives: lease, credential mint,
 * container start, restore, build, init, plan/apply, state persistence, and
 * the Core ledger commit all happen inside it. When the platform cuts the
 * alarm off, the runner reply has no receiver and an Apply ends
 * `runner_mutation_indeterminate` with its partial state lost.
 */
const DURABLE_OBJECT_ALARM_WALL_MS = 15 * 60 * 1000;

/**
 * Time kept back from the alarm wall for everything that must happen after
 * the runner stops on its own deadline: the runner's reply, the Durable
 * Object's partial-state and completion-receipt writes, the Core ledger
 * commit, and this owner's record update.
 */
const RUN_OWNER_EXECUTION_RESERVE_MS = 2 * 60 * 1000;

/**
 * What one alarm invocation gives a dispatch. The runner executes against
 * this deadline (see `RunExecutionControl.deadlineAt`), so its own definite
 * timeout path, which persists state, always fires before the platform kills
 * the alarm.
 */
export const RUN_OWNER_DISPATCH_BUDGET_MS =
  DURABLE_OBJECT_ALARM_WALL_MS - RUN_OWNER_EXECUTION_RESERVE_MS;

type DispatchableRunAction = "plan" | "apply" | "source_sync" | "restore";

interface RunOwnerStartRequest {
  readonly kind: "takosumi.opentofu-run-owner.start@v1";
  readonly action: OpenTofuRunAction;
  readonly runId: string;
  readonly workspaceId: string;
  readonly cause?: "controller_retry" | "scheduled_repair" | "approval_received";
  readonly queueAttempt?: number;
  readonly messageId?: string;
}

/**
 * The owner record's own lifecycle vocabulary.
 *
 * It is the canonical `RunStatus` with `queued` replaced by `scheduled`: the
 * owner is the thing that queues, so "queued" is not a state it can be in.
 * Deriving it — rather than declaring a parallel union inline — is what makes
 * {@link RUN_OWNER_PROGRESS_PHASE} below exhaustive against the contract: a new
 * `RunStatus` fails to compile here until it is classified, instead of falling
 * into the settled half by negation.
 */
type RunOwnerStatus = "scheduled" | Exclude<RunStatus, "queued">;

const RUN_OWNER_PROGRESS_PHASE: {
  readonly [S in RunOwnerStatus]: RunProgressPhase;
} = {
  scheduled: "in-flight",
  ...RUN_PROGRESS_PHASE,
};

interface RunOwnerRecord {
  readonly kind: "takosumi.opentofu-run-owner@v1";
  readonly action: DispatchableRunAction;
  readonly requestedAction: OpenTofuRunAction;
  readonly runId: string;
  readonly workspaceId: string;
  readonly status: RunOwnerStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly nextAttemptAt?: string;
  readonly queueAttempt?: number;
  readonly messageId?: string;
  readonly lastScheduleCause?: "controller_retry";
  readonly lastError?: string;
  /** Exact terminal status observed from the canonical Run ledger. */
  readonly observedRunStatus?: Exclude<RunStatus, "queued" | "running">;
  /**
   * Controller/ledger poll bookkeeping. Absent on records written before the
   * poll budget existed; treated as "no poll in flight", which restarts the
   * budget rather than inheriting an unbounded one.
   */
  readonly pollAttempts?: number;
  readonly pollingSince?: string;
  readonly lastPolledStatus?: string;
  readonly approvalWakeRequested?: true;
  /**
   * Post-staleness re-entries this owner has already scheduled for this run.
   * Absent on records written before the re-entry existed; absent is "none
   * scheduled yet", which is exactly the state a run needs the re-entry in.
   */
  readonly staleReentryAttempts?: number;
}

interface DurableObjectState {
  readonly id?: unknown;
  readonly storage: DurableObjectStorage;
}

/** Bounds of the invocation a dispatch runs in. */
export interface RunOwnerDispatchControl {
  readonly onPlanApprovalPending?: (expiresAt: number) => void;
  /** Absolute epoch-ms instant the runner must finish by; absent = unbounded. */
  readonly deadlineAt?: number;
}

interface DurableObjectStorage extends InspectionStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number): Promise<void>;
  deleteAlarm?(): Promise<void>;
}

export interface OpenTofuRunOwnerObjectDeps {
  readonly now?: () => number;
  readonly random?: () => number;
  readonly dispatch?: (
    dispatch: {
      readonly action: DispatchableRunAction;
      readonly runId: string;
      readonly workspaceId: string;
    },
    env: CloudflareWorkerEnv,
    control?: RunOwnerDispatchControl,
  ) => Promise<void>;
  readonly readRunStatus?: (
    dispatch: {
      readonly action: DispatchableRunAction;
      readonly runId: string;
      readonly workspaceId: string;
    },
    env: CloudflareWorkerEnv,
  ) => Promise<RunStatus | undefined>;
  readonly markRetriesExhausted?: (
    dispatch: {
      readonly action: DispatchableRunAction;
      readonly runId: string;
      readonly workspaceId: string;
    },
    env: CloudflareWorkerEnv,
    reason?: string,
  ) => Promise<void>;
}

/**
 * Per-run execution owner for asynchronously scheduled OpenTofu work.
 *
 * The create path persists only the run identity here. The owner alarm performs
 * the long controller dispatch and owns retry/final-failure bookkeeping, so an
 * HTTP request lifetime never bounds a plan/apply/restore/source-sync run. The
 * alarm's own wall time does: a plan/apply gets {@link RUN_OWNER_DISPATCH_BUDGET_MS}
 * from the alarm start and is handed that deadline, so it ends on the runner's
 * definite timeout path instead of being cut off with the alarm. Supporting
 * longer runs needs execution outside the alarm (architecture audit A-01).
 */
export class OpenTofuRunOwnerObject {
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #dispatch: NonNullable<OpenTofuRunOwnerObjectDeps["dispatch"]>;
  readonly #readRunStatus: NonNullable<
    OpenTofuRunOwnerObjectDeps["readRunStatus"]
  >;
  readonly #markRetriesExhausted: NonNullable<
    OpenTofuRunOwnerObjectDeps["markRetriesExhausted"]
  >;

  constructor(
    readonly state: DurableObjectState,
    readonly env: CloudflareWorkerEnv,
    deps: OpenTofuRunOwnerObjectDeps = {},
  ) {
    this.#now = deps.now ?? (() => Date.now());
    this.#random = deps.random ?? Math.random;
    this.#dispatch = deps.dispatch ?? dispatchToController;
    this.#readRunStatus = deps.readRunStatus ?? readRunStatusFromController;
    this.#markRetriesExhausted =
      deps.markRetriesExhausted ?? markRunRetriesExhausted;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === INSPECTION_PATH) {
      return inspectOnRunOwner(request, this.env, this.state, () => cachedRunOwnerDeployControlService(this.env));
    }
    if (url.pathname === CHECK_START_PATH) {
      return startCheckOnRunOwner(request, this.env, this.state, this.#now());
    }
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, role: "opentofu-run-owner" });
    }
    if (url.pathname === "/debug" && request.method === "GET") {
      return Response.json(await this.#debugState());
    }
    if (url.pathname === "/drain" && request.method === "POST") {
      const deadlineAt = clampRunDeadline(
        undefined,
        this.#now(),
        this.#maxDurationMs(),
      );
      await this.#dispatchDueRun({
        drainControllerRetry: true,
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
      });
      return Response.json(await this.#debugState());
    }
    if (request.method !== "POST") {
      return Response.json({ error: "method not allowed" }, { status: 405 });
    }
    try {
      if (trimPath(url.pathname) !== "start") {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      const input = parseStartRequest(await readJsonObject(request));
      const record = await this.#schedule(input);
      return Response.json(
        {
          accepted: true,
          runId: record.runId,
          status: record.status,
          attempts: record.attempts,
        },
        { status: 202 },
      );
    } catch {
      return Response.json(
        { error: "invalid run owner request" },
        { status: 400 },
      );
    }
  }

  #maxDurationMs(): number | undefined {
    const rawMaxDuration = this.env[RUN_QUOTA_MAX_DURATION_MS_ENV];
    return typeof rawMaxDuration === "string"
      ? runQuotaConfigFromEnv({
          [RUN_QUOTA_MAX_DURATION_MS_ENV]: rawMaxDuration,
        })?.maxDurationMs
      : undefined;
  }

  async alarm(): Promise<void> {
    if (await runCheckAlarm(this.state.storage, () => cachedRunOwnerDeployControlService(this.env), this.#now)) return;
    // Measured once per invocation, from the alarm start.
    const nowMs = this.#now();
    const deadlineAt = clampRunDeadline(
      nowMs + RUN_OWNER_DISPATCH_BUDGET_MS,
      nowMs,
      this.#maxDurationMs(),
    )!;
    try {
      await this.#dispatchDueRun({ drainControllerRetry: false, deadlineAt });
    } catch {
      const retryAt = this.#now() + RUN_OWNER_RETRY_BASE_DELAY_MS;
      await this.#scheduleAlarm(retryAt);
    }
  }

  #observesApproval(workspaceId: string) {
    return this.env.TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS === "1" &&
      (this.env.TAKOSUMI_STAGING_RUNNER_WORKSPACE_ID === undefined ||
        runnerBillingWorkspaceAllowed(this.env, workspaceId));
  }

  async #schedule(input: RunOwnerStartRequest): Promise<RunOwnerRecord> {
    const action = dispatchableAction(input.action);
    if (!action) {
      throw new Error("unsupported run action");
    }
    const existing = await this.#readRecord();
    if (input.cause === "approval_received" && (!this.#observesApproval(input.workspaceId) || action !== "plan" ||
        (existing && (existing.workspaceId !== input.workspaceId || existing.runId !== input.runId ||
          existing.action !== action)))) throw new Error("invalid approval wake");
    if (existing) {
      const now = this.#now();
      if (input.cause === "approval_received" && existing.status === "running") {
        // Approval can arrive while the first admission read is in flight.
        // Don't start a second consumer. Preserve the wake for its return.
        const pending = { ...existing, approvalWakeRequested: true as const };
        await this.#writeRecord(pending);
        return pending;
      }
      if (existing.status === "scheduled" && existing.lastPolledStatus === APPROVAL_WAIT_STATUS) {
        if (input.cause !== "approval_received") {
          await this.#scheduleAlarm(parseIsoMs(existing.nextAttemptAt!, now));
          return existing;
        }
        const resumed = { ...clearRetryState(existing), updatedAt: new Date(now).toISOString() };
        await this.#writeRecord(resumed);
        await this.#scheduleAlarm(now);
        return resumed;
      }
      const waitingInActiveBackoff =
        existing.status === "scheduled" &&
        (existing.lastPolledStatus === CAPSULE_LEASE_BUSY_STATUS ||
          existing.lastPolledStatus === CONTROLLER_REQUEUE_STATUS ||
          existing.lastError === CAPSULE_LEASE_BUSY_REASON) &&
        existing.nextAttemptAt !== undefined &&
        parseIsoMs(existing.nextAttemptAt, now) > now;
      // A repair wake can restore a missing alarm, but must NEVER accelerate an
      // active lease wait or controller-requeue exponential backoff.
      if (waitingInActiveBackoff) {
        await this.#scheduleAlarm(parseIsoMs(existing.nextAttemptAt!, now));
        return existing;
      }
      if (
        input.cause === "controller_retry" &&
        existing.lastPolledStatus !== CAPSULE_LEASE_BUSY_STATUS &&
        !(existing.status === "scheduled" && existing.lastError === CAPSULE_LEASE_BUSY_REASON)
      ) {
        const progressed = existing.lastPolledStatus !== CONTROLLER_REQUEUE_STATUS;
        const polls = progressed ? 0 : (existing.pollAttempts ?? 0);
        const pollingSince =
          progressed || !existing.pollingSince
            ? new Date(now).toISOString()
            : existing.pollingSince;
        const decision = RUN_OWNER_CONTROLLER_POLL.next({
          polls,
          elapsedMs: now - parseIsoMs(pollingSince, now),
          now,
          reason: "controller-managed retry",
        });
        if (decision.kind === "deadline-exceeded") {
          log.error("takosumi.run_owner.controller_poll_deadline_exceeded", {
            runId: existing.runId,
            workspaceId: existing.workspaceId,
            action: existing.action,
            observedStatus: CONTROLLER_REQUEUE_STATUS,
            poll: decision.poll,
            elapsedMs: decision.elapsedMs,
            deadlineMs: decision.deadlineMs,
            reason: decision.reason,
          });
          const diagnostic =
            `poll-deadline-exceeded: runner capacity or execution did not start within ${decision.deadlineMs}ms (${decision.reason})`;
          try {
            await this.#markRetriesExhausted(
              {
                action: existing.action,
                runId: existing.runId,
                workspaceId: existing.workspaceId,
              },
              this.env,
              diagnostic,
            );
          } catch {
            // Best-effort ledger backstop; still park the DO so it never loops.
          }
          const finishedAt = new Date(now).toISOString();
          const { nextAttemptAt: _ignoredNextAttempt, ...terminalBase } = existing;
          void _ignoredNextAttempt;
          const parkedRecord: RunOwnerRecord = {
            ...terminalBase,
            status: "failed",
            updatedAt: finishedAt,
            finishedAt,
            ...(input.queueAttempt !== undefined
              ? { queueAttempt: input.queueAttempt }
              : {}),
            ...(input.messageId ? { messageId: input.messageId } : {}),
            lastScheduleCause: "controller_retry",
            lastError: `${decision.reason} (poll deadline exceeded after ${decision.elapsedMs}ms)`,
            lastPolledStatus: CONTROLLER_REQUEUE_STATUS,
            pollingSince,
            pollAttempts: decision.poll,
          };
          await this.#writeRecord(parkedRecord);
          await this.state.storage.deleteAlarm?.();
          return parkedRecord;
        }
        const delayMs = controllerRequeueBackoffDelayMs(polls, this.#random);
        const nextAttemptMs = now + delayMs;
        const { finishedAt, observedRunStatus, ...retryBase } = existing;
        void finishedAt;
        void observedRunStatus;
        const retryRecord: RunOwnerRecord = {
          ...retryBase,
          status: "scheduled",
          updatedAt: new Date(now).toISOString(),
          nextAttemptAt: new Date(nextAttemptMs).toISOString(),
          ...(input.queueAttempt !== undefined
            ? { queueAttempt: input.queueAttempt }
            : {}),
          ...(input.messageId ? { messageId: input.messageId } : {}),
          lastScheduleCause: "controller_retry",
          lastError: "controller-managed retry",
          lastPolledStatus: CONTROLLER_REQUEUE_STATUS,
          pollingSince,
          pollAttempts: decision.poll,
        };
        await this.#writeRecord(retryRecord);
        await this.#scheduleAlarm(nextAttemptMs);
        return retryRecord;
      }
      if (isTerminalOwnerStatus(existing.status)) {
        const runStatus = await this.#readRunStatus(
          {
            action,
            runId: input.runId,
            workspaceId: input.workspaceId,
          },
          this.env,
        ).catch(() => undefined);
        if (isRunStillDispatchable(runStatus)) {
          const now = this.#now();
          const {
            finishedAt,
            observedRunStatus,
            pollingSince: _stalePollingSince,
            pollAttempts: _stalePollAttempts,
            lastPolledStatus: _staleLastPolledStatus,
            ...retryBase
          } = existing;
          void finishedAt;
          void observedRunStatus;
          void _stalePollingSince;
          void _stalePollAttempts;
          void _staleLastPolledStatus;
          const retryRecord: RunOwnerRecord = {
            ...retryBase,
            action,
            requestedAction: input.action,
            status: "scheduled",
            updatedAt: new Date(now).toISOString(),
            nextAttemptAt: new Date(now).toISOString(),
            ...(input.queueAttempt !== undefined
              ? { queueAttempt: input.queueAttempt }
              : {}),
            ...(input.messageId ? { messageId: input.messageId } : {}),
            lastError: `ledger remained ${runStatus} after terminal owner record`,
          };
          await this.#writeRecord(retryRecord);
          await this.#scheduleAlarm(now);
          return retryRecord;
        }
        return existing;
      }
      const alarmAt =
        existing.status === "running"
          ? parseIsoMs(existing.updatedAt, this.#now()) +
            RUN_OWNER_RUNNING_STALE_MS
          : existing.nextAttemptAt
            ? parseIsoMs(existing.nextAttemptAt, this.#now())
            : this.#now();
      await this.#scheduleAlarm(alarmAt);
      return existing;
    }
    const now = this.#now();
    const nowIso = new Date(now).toISOString();
    const record: RunOwnerRecord = {
      kind: "takosumi.opentofu-run-owner@v1",
      action,
      requestedAction: input.action,
      runId: input.runId,
      workspaceId: input.workspaceId,
      status: "scheduled",
      attempts: 0,
      maxAttempts: RUN_OWNER_MAX_ATTEMPTS,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(input.queueAttempt !== undefined
        ? { queueAttempt: input.queueAttempt }
        : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
    };
    await this.state.storage.put(RUN_OWNER_RECORD_KEY, record);
    await this.#scheduleAlarm(now);
    return record;
  }

  async #dispatchDueRun(
    options: {
      readonly drainControllerRetry?: boolean;
      /** Set only by {@link alarm}; an HTTP `/drain` has a connected caller. */
      readonly deadlineAt?: number;
    } = {},
  ): Promise<void> {
    const record = await this.#readRecord();
    if (!record) return;
    if (isTerminalOwnerStatus(record.status)) {
      await this.state.storage.deleteAlarm?.();
      return;
    }
    const now = this.#now();
    if (record.nextAttemptAt && parseIsoMs(record.nextAttemptAt, now) > now) {
      await this.#scheduleAlarm(parseIsoMs(record.nextAttemptAt, now));
      return;
    }
    if (record.status === "running") {
      const staleAt =
        parseIsoMs(record.updatedAt, now) + RUN_OWNER_RUNNING_STALE_MS;
      if (staleAt > now) {
        await this.#scheduleAlarm(staleAt);
        return;
      }
    }
    const startedAt = new Date(now).toISOString();
    const base = clearRetryState(record);
    await this.#writeRecord({
      ...base,
      // Retain lease-wait and controller-requeue poll state across the next
      // dispatch so consecutive transient failures advance exponential backoff.
      ...(record.lastPolledStatus === CAPSULE_LEASE_BUSY_STATUS ||
        record.lastPolledStatus === CONTROLLER_REQUEUE_STATUS
        ? {
          lastPolledStatus: record.lastPolledStatus,
          pollingSince: record.pollingSince,
          pollAttempts: record.pollAttempts,
        }
        : {}),
      status: "running",
      startedAt: record.startedAt ?? startedAt,
      updatedAt: startedAt,
    });
    await this.#scheduleAlarm(now + RUN_OWNER_RUNNING_STALE_MS);
    try {
      const dispatch = {
        action: record.action,
        runId: record.runId,
        workspaceId: record.workspaceId,
      };
      let reviewUntil: number | undefined;
      const control: RunOwnerDispatchControl = {
        ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
        ...(record.action === "plan" && this.#observesApproval(record.workspaceId) ? {
          onPlanApprovalPending: (expiry: number) => {
            if (Number.isSafeInteger(expiry) && expiry > now && expiry <= now + 3_600_000) reviewUntil = expiry;
          },
        } : {}),
      };
      await this.#dispatch(dispatch, this.env, control);
      const runStatus = await this.#readRunStatus(dispatch, this.env).catch(
        () => "unknown" as const,
      );
      if (runStatus === undefined || runStatus === "unknown") {
        await this.#pollController({
          record,
          base,
          startedAt,
          observedStatus: "unknown",
          reason: "run status unavailable after dispatch",
        });
        return;
      }
      if (runStatus === "queued" && reviewUntil !== undefined) {
        const current = await this.#readRecord();
        const at = this.#now();
        const wakeAt = current?.approvalWakeRequested ? at : Math.max(at, reviewUntil);
        await this.#writeRecord({
          ...base, status: "scheduled", updatedAt: new Date(at).toISOString(),
          nextAttemptAt: new Date(wakeAt).toISOString(), lastPolledStatus: APPROVAL_WAIT_STATUS,
        });
        await this.#scheduleAlarm(wakeAt);
        return;
      }
      if (isRunStillDispatchable(runStatus)) {
        await this.#pollController({
          record,
          base,
          startedAt,
          observedStatus: runStatus,
          reason: `run remained ${runStatus} after dispatch`,
        });
        return;
      }
      await this.#finishObservedRun(base, runStatus, record.attempts + 1, startedAt);
    } catch (error) {
      const inlineControllerRetry =
        options.drainControllerRetry === true &&
        options.deadlineAt === undefined;
      const retryReady = await this.#recordDispatchFailure(
        record,
        error,
        inlineControllerRetry,
        startedAt,
      );
      if (retryReady && inlineControllerRetry) {
        await this.#dispatchDueRun({ drainControllerRetry: false });
      }
    }
  }

  /**
   * Re-arms the alarm for a run whose controller/ledger state has not settled
   * yet. Every path out of here either advances a persisted poll counter with a
   * capped, jittered delay, or ends the loop at the deadline with an error log —
   * there is no branch that re-arms without accounting.
   */
  async #pollController(input: {
    readonly record: RunOwnerRecord;
    readonly base: RunOwnerRecord;
    readonly startedAt: string;
    /**
     * The ledger status this poll observed, or a synthetic token when the
     * ledger could not be read or the dispatch hit an infrastructure requeue
     * or a busy Capsule lease. Only a real in-flight status is evidence that
     * a run is still there to re-enter.
     */
    readonly observedStatus:
      | RunStatus
      | "unknown"
      | typeof CAPSULE_LEASE_BUSY_STATUS
      | typeof CONTROLLER_REQUEUE_STATUS;
    readonly reason: string;
  }): Promise<void> {
    const now = this.#now();
    // A different observed status is progress, so the backoff (and the budget)
    // restart. Only a stuck observation is allowed to accumulate.
    const progressed = input.record.lastPolledStatus !== input.observedStatus;
    const polls = progressed ? 0 : (input.record.pollAttempts ?? 0);
    const pollingSince =
      progressed || !input.record.pollingSince
        ? new Date(now).toISOString()
        : input.record.pollingSince;
    const waitingForLease = input.observedStatus === CAPSULE_LEASE_BUSY_STATUS;
    const schedule = waitingForLease
      ? RUN_OWNER_CAPSULE_LEASE_POLL
      : RUN_OWNER_CONTROLLER_POLL;
    const decision = schedule.next({
      polls,
      elapsedMs: now - parseIsoMs(pollingSince, now),
      now,
      reason: input.reason,
    });
    const fields = {
      runId: input.record.runId,
      workspaceId: input.record.workspaceId,
      action: input.record.action,
      observedStatus: input.observedStatus,
    };
    if (decision.kind === "deadline-exceeded" && waitingForLease) {
      // A different holder may renew the lease. Keep this Run recoverable on
      // hosts without a repair cron, at the slowest cadence, until the lease
      // can be acquired or the canonical ledger reports a settled Run.
      const status = await this.#readRunStatus(input.record, this.env).catch(
        () => undefined,
      );
      if (status !== undefined && !isRunStillDispatchable(status)) {
        await this.#finishObservedRun(
          input.base,
          status,
          input.record.attempts,
          input.startedAt,
        );
        return;
      }
    }
    if (decision.kind === "deadline-exceeded" && !waitingForLease) {
      log.error("takosumi.run_owner.controller_poll_deadline_exceeded", {
        ...fields,
        poll: decision.poll,
        elapsedMs: decision.elapsedMs,
        deadlineMs: decision.deadlineMs,
        reason: decision.reason,
      });
      // A non-terminal ledger row after the poll budget is not proof that this
      // run failed. It is the shape of a run whose Core invocation died: the
      // row is still `running`, the heartbeat stops, and the controller takes
      // the run over only once that heartbeat is stale. Spend the one bounded
      // re-entry past that boundary first; park only when it is already spent.
      const reentries = input.record.staleReentryAttempts ?? 0;
      const observedRunStatus: RunStatus | undefined =
        input.observedStatus === "unknown" ||
          input.observedStatus === CONTROLLER_REQUEUE_STATUS
          ? undefined
          : input.observedStatus;
      if (
        isRunStillDispatchable(observedRunStatus) &&
        reentries < RUN_OWNER_STALE_REENTRY_MAX_ATTEMPTS
      ) {
        const reentryAt = Math.max(
          // One requeue tick, so this is a scheduled re-entry rather than a
          // same-tick re-arm of the alarm that just hit the deadline.
          now + RUN_OWNER_CONTROLLER_REQUEUE_DELAY_MS,
          parseIsoMs(input.record.startedAt ?? input.startedAt, now) +
            RUN_OWNER_HEARTBEAT_STALE_MS +
            RUN_OWNER_STALE_REENTRY_MARGIN_MS,
        );
        log.warn("takosumi.run_owner.stale_reentry_scheduled", {
          ...fields,
          poll: decision.poll,
          elapsedMs: decision.elapsedMs,
          reentryAt,
          staleReentryAttempts: reentries + 1,
        });
        await this.#writeRecord({
          ...input.base,
          status: "scheduled",
          startedAt: input.record.startedAt ?? input.startedAt,
          updatedAt: new Date(now).toISOString(),
          nextAttemptAt: new Date(reentryAt).toISOString(),
          lastScheduleCause: "controller_retry",
          lastError: `${decision.reason} (poll deadline exceeded after ${decision.elapsedMs}ms; post-staleness re-entry scheduled)`,
          // The poll budget is deliberately NOT restarted: the re-entry buys
          // exactly one dispatch, not another fifteen minutes of polling.
          ...(input.record.pollAttempts !== undefined
            ? { pollAttempts: input.record.pollAttempts }
            : {}),
          ...(input.record.pollingSince
            ? { pollingSince: input.record.pollingSince }
            : {}),
          lastPolledStatus: input.observedStatus,
          staleReentryAttempts: reentries + 1,
        });
        await this.#scheduleAlarm(reentryAt);
        return;
      }
      // Transition any still-queued D1 ledger row to `failed` before parking
      // the DO so the scheduled run-repair sweep does not re-arm a zombie loop.
      // `markRunFailed` is strictly queued-only and leaves actively `running`
      // or already-terminal rows untouched.
      const pollDiagnostic = reentries > 0
        ? `poll-deadline-exceeded: run did not settle within ${decision.deadlineMs}ms after post-staleness re-entry (${decision.reason})`
        : `poll-deadline-exceeded: runner capacity or ledger settlement timed out after ${decision.deadlineMs}ms (${decision.reason})`;
      try {
        await this.#markRetriesExhausted(
          {
            action: input.record.action,
            runId: input.record.runId,
            workspaceId: input.record.workspaceId,
          },
          this.env,
          pollDiagnostic,
        );
      } catch {
        // Best-effort ledger backstop; still park the DO.
      }
      const finishedAt = new Date(now).toISOString();
      await this.#writeRecord({
        ...input.base,
        status: "failed",
        startedAt: input.record.startedAt ?? input.startedAt,
        finishedAt,
        updatedAt: finishedAt,
        lastError: reentries > 0
          ? `${decision.reason} (poll deadline exceeded after ${decision.elapsedMs}ms; post-staleness re-entry did not settle the run)`
          : `${decision.reason} (poll deadline exceeded after ${decision.elapsedMs}ms)`,
        ...(reentries > 0 ? { staleReentryAttempts: reentries } : {}),
      });
      await this.state.storage.deleteAlarm?.();
      return;
    }
    const delayMs = decision.kind === "poll"
      ? decision.delayMs
      : RUN_OWNER_CONTROLLER_POLL_MAX_DELAY_MS;
    const nextAttemptAt = decision.kind === "poll"
      ? decision.at
      : this.#now() + delayMs;
    log.warn("takosumi.run_owner.controller_poll_scheduled", {
      ...fields,
      poll: decision.poll,
      delayMs,
      reason: decision.reason,
    });
    await this.#writeRecord({
      ...input.base,
      status: "scheduled",
      startedAt: input.record.startedAt ?? input.startedAt,
      updatedAt: new Date(now).toISOString(),
      nextAttemptAt: new Date(nextAttemptAt).toISOString(),
      lastScheduleCause: "controller_retry",
      lastError: decision.reason,
      pollAttempts: decision.poll,
      pollingSince,
      lastPolledStatus: input.observedStatus,
    });
    await this.#scheduleAlarm(nextAttemptAt);
  }

  async #finishObservedRun(
    record: RunOwnerRecord,
    status: NonNullable<RunOwnerRecord["observedRunStatus"]>,
    attempts: number,
    startedAt: string,
  ): Promise<void> {
    const finishedAt = new Date(this.#now()).toISOString();
    await this.#writeRecord({
      ...record,
      status,
      observedRunStatus: status,
      attempts,
      startedAt: record.startedAt ?? startedAt,
      finishedAt,
      updatedAt: finishedAt,
    });
    await this.state.storage.deleteAlarm?.();
  }

  async #recordDispatchFailure(
    record: RunOwnerRecord,
    error: unknown,
    immediateControllerRetry: boolean,
    startedAt: string,
  ): Promise<boolean> {
    if (error instanceof CapsuleLeaseBusyError) {
      await this.#pollController({
        record,
        base: clearRetryState(record),
        startedAt,
        observedStatus: CAPSULE_LEASE_BUSY_STATUS,
        reason: CAPSULE_LEASE_BUSY_REASON,
      });
      return false;
    }
    if (isControllerManagedRetryError(error)) {
      const existing = await this.#readRecord();
      const now = this.#now();
      const current = existing?.runId === record.runId ? existing : record;
      // If a concurrent `controller_retry` start message already placed this
      // run into active exponential backoff during `#dispatch`, preserve that
      // scheduled alarm instead of double-counting the same retry attempt.
      if (
        !immediateControllerRetry &&
        existing?.runId === record.runId &&
        existing.status === "scheduled" &&
        existing.lastPolledStatus === CONTROLLER_REQUEUE_STATUS &&
        existing.nextAttemptAt !== undefined &&
        parseIsoMs(existing.nextAttemptAt, now) > now
      ) {
        await this.#scheduleAlarm(parseIsoMs(existing.nextAttemptAt, now));
        return false;
      }
      // Runner-infrastructure requeue is a wait for capacity, not a dispatch
      // failure, so it is accounted on the poll budget instead of the attempt
      // budget. Without that budget this branch re-armed every second forever
      // whenever the runner pool stayed unavailable.
      const progressed = current.lastPolledStatus !== CONTROLLER_REQUEUE_STATUS;
      const polls = progressed ? 0 : (current.pollAttempts ?? 0);
      const pollingSince =
        progressed || !current.pollingSince
          ? new Date(now).toISOString()
          : current.pollingSince;
      const decision = RUN_OWNER_CONTROLLER_POLL.next({
        polls,
        elapsedMs: now - parseIsoMs(pollingSince, now),
        now,
        reason: "controller-managed retry",
      });
      if (decision.kind === "deadline-exceeded") {
        log.error("takosumi.run_owner.controller_poll_deadline_exceeded", {
          runId: record.runId,
          workspaceId: record.workspaceId,
          action: record.action,
          observedStatus: CONTROLLER_REQUEUE_STATUS,
          poll: decision.poll,
          elapsedMs: decision.elapsedMs,
          deadlineMs: decision.deadlineMs,
          reason: decision.reason,
        });
        const requeueDiagnostic =
          `poll-deadline-exceeded: runner capacity unavailable for ${decision.deadlineMs}ms (${decision.reason})`;
        try {
          await this.#markRetriesExhausted(
            {
              action: record.action,
              runId: record.runId,
              workspaceId: record.workspaceId,
            },
            this.env,
            requeueDiagnostic,
          );
        } catch {
          // Best-effort ledger backstop; still park the DO.
        }
        const finishedAt = new Date(now).toISOString();
        await this.#writeRecord({
          ...current,
          status: "failed",
          finishedAt,
          updatedAt: finishedAt,
          lastError: `${decision.reason} (poll deadline exceeded after ${decision.elapsedMs}ms)`,
        });
        await this.state.storage.deleteAlarm?.();
        return false;
      }
      // Honor full-jittered exponential backoff (5s -> 15s -> 45s) on alarm
      // retries; only synchronous `/drain` with no alarm deadline retries inline.
      const delayMs = controllerRequeueBackoffDelayMs(polls, this.#random);
      const nextAttemptMs = immediateControllerRetry ? now : now + delayMs;
      const next: RunOwnerRecord = {
        ...current,
        status: "scheduled",
        updatedAt: new Date(now).toISOString(),
        nextAttemptAt: new Date(nextAttemptMs).toISOString(),
        lastScheduleCause: "controller_retry",
        lastError: "controller-managed retry",
        pollAttempts: decision.poll,
        pollingSince,
        lastPolledStatus: CONTROLLER_REQUEUE_STATUS,
      };
      await this.#writeRecord(next);
      await this.#scheduleAlarm(nextAttemptMs);
      return immediateControllerRetry;
    }
    const failure = runDispatchFailureMessage(error);
    const decision = retryScheduleFor(record).next({
      attempts: record.attempts,
      now: this.#now(),
      reason: failure,
    });
    const attempts = decision.attempt;
    if (decision.kind === "exhausted") {
      log.error("takosumi.run_owner.dispatch_retries_exhausted", {
        runId: record.runId,
        workspaceId: record.workspaceId,
        action: record.action,
        attempt: decision.attempt,
        maxAttempts: decision.maxAttempts,
        reason: decision.reason,
      });
      try {
        await this.#markRetriesExhausted(
          {
            action: record.action,
            runId: record.runId,
            workspaceId: record.workspaceId,
          },
          this.env,
        );
      } catch {
        // Best-effort ledger backstop. The owner record still becomes failed
        // so the DO never loops forever on a broken failure-record path.
      }
      const finishedAt = new Date(this.#now()).toISOString();
      await this.#writeRecord({
        ...record,
        status: "failed",
        attempts,
        finishedAt,
        updatedAt: finishedAt,
        lastError: failure,
      });
      await this.state.storage.deleteAlarm?.();
      return false;
    }
    log.warn("takosumi.run_owner.dispatch_retry_scheduled", {
      runId: record.runId,
      workspaceId: record.workspaceId,
      action: record.action,
      attempt: decision.attempt,
      delayMs: decision.delayMs,
      reason: decision.reason,
    });
    await this.#writeRecord({
      ...record,
      status: "scheduled",
      attempts,
      updatedAt: new Date(this.#now()).toISOString(),
      nextAttemptAt: new Date(decision.at).toISOString(),
      lastError: failure,
    });
    await this.#scheduleAlarm(decision.at);
    return false;
  }

  async #readRecord(): Promise<RunOwnerRecord | undefined> {
    const record = await this.state.storage.get<RunOwnerRecord | { action: "compatibility_check" }>(RUN_OWNER_RECORD_KEY);
    // An inspection has no scheduled or dispatchable action. A wake, retry
    // or /drain must never convert its receipt into another Run.
    if (record?.action === "compatibility_check") throw new Error("Inspection is owned by its source reader");
    return record;
  }

  async #debugState(): Promise<{
    readonly record?: RunOwnerRecord;
    readonly alarmAt?: number;
    readonly alarmAtIso?: string;
  }> {
    const record = await this.#readRecord();
    const alarmAt = await this.state.storage.getAlarm?.().catch(() => null);
    return {
      ...(record ? { record } : {}),
      ...(typeof alarmAt === "number"
        ? { alarmAt, alarmAtIso: new Date(alarmAt).toISOString() }
        : {}),
    };
  }

  async #writeRecord(record: RunOwnerRecord): Promise<void> {
    const normalized = Object.fromEntries(
      Object.entries(record).filter(([, value]) => value !== undefined),
    ) as RunOwnerRecord;
    await this.state.storage.put(RUN_OWNER_RECORD_KEY, normalized);
  }

  async #scheduleAlarm(scheduledTime: number): Promise<void> {
    await this.state.storage.setAlarm?.(scheduledTime);
  }
}

async function dispatchToController(
  dispatch: {
    readonly action: DispatchableRunAction;
    readonly runId: string;
    readonly workspaceId: string;
  },
  env: CloudflareWorkerEnv,
  control: RunOwnerDispatchControl = {},
): Promise<void> {
  const service = await cachedRunOwnerDeployControlService(env);
  await service.dispatchOwnedRun(dispatch, control);
}

async function readRunStatusFromController(
  dispatch: {
    readonly action: DispatchableRunAction;
    readonly runId: string;
    readonly workspaceId: string;
  },
  env: CloudflareWorkerEnv,
): Promise<RunStatus | undefined> {
  const service = await cachedRunOwnerDeployControlService(env);
  return (await service.operations.getRun(dispatch.runId)).status;
}

async function markRunRetriesExhausted(
  dispatch: {
    readonly action: DispatchableRunAction;
    readonly runId: string;
    readonly workspaceId: string;
  },
  env: CloudflareWorkerEnv,
  reason = "retries-exhausted",
): Promise<void> {
  if (!env.TAKOSUMI_CONTROL_DB) return;
  try {
    const service = await cachedRunOwnerDeployControlService(env);
    await service.operations.controller.markRunFailed(
      dispatch.action,
      dispatch.runId,
      reason,
    );
  } catch {
    // Best-effort terminal backstop; the owner record still moves to failed so
    // the Durable Object does not loop forever.
  }
}

function parseStartRequest(
  record: Record<string, unknown>,
): RunOwnerStartRequest {
  if (record.kind !== "takosumi.opentofu-run-owner.start@v1") {
    throw new Error("invalid run owner kind");
  }
  const action = parseAction(record.action);
  const runId = nonEmptyString(record.runId);
  const workspaceId = nonEmptyString(record.workspaceId);
  if (!runId || !workspaceId) {
    throw new Error("runId and workspaceId are required");
  }
  const queueAttempt =
    typeof record.queueAttempt === "number" &&
    Number.isFinite(record.queueAttempt)
      ? Math.max(1, Math.floor(record.queueAttempt))
      : undefined;
  const messageId = nonEmptyString(record.messageId);
  const cause =
    record.cause === "controller_retry" || record.cause === "scheduled_repair" || record.cause === "approval_received"
      ? record.cause
      : undefined;
  return {
    kind: "takosumi.opentofu-run-owner.start@v1",
    action,
    runId,
    workspaceId,
    ...(cause ? { cause } : {}),
    ...(queueAttempt !== undefined ? { queueAttempt } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

function parseAction(action: unknown): OpenTofuRunAction {
  if (
    action === "plan" ||
    action === "apply" ||
    action === "destroy" ||
    action === "source_sync" ||
    action === "compatibility_check" ||
    action === "backup" ||
    action === "restore"
  ) {
    return action;
  }
  throw new Error("invalid run action");
}

function dispatchableAction(
  action: OpenTofuRunAction,
): DispatchableRunAction | undefined {
  if (action === "destroy") return "apply";
  if (
    action === "plan" ||
    action === "apply" ||
    action === "source_sync" ||
    action === "restore"
  ) {
    return action;
  }
  return undefined;
}

function clearRetryState(record: RunOwnerRecord): RunOwnerRecord {
  const {
    nextAttemptAt,
    lastError,
    lastScheduleCause,
    pollAttempts,
    pollingSince,
    lastPolledStatus,
    approvalWakeRequested,
    ...cleaned
  } = record;
  void nextAttemptAt;
  void lastError;
  void lastScheduleCause;
  void pollAttempts;
  void pollingSince;
  void lastPolledStatus;
  void approvalWakeRequested;
  return cleaned as RunOwnerRecord;
}

/**
 * The persisted `maxAttempts` stays the authority so an in-flight record keeps
 * the budget it was created with; only the delay shape comes from the module
 * constants.
 */
function retryScheduleFor(record: RunOwnerRecord): RetrySchedule {
  return new RetrySchedule({
    minDelayMs: RUN_OWNER_RETRY_BASE_DELAY_MS,
    maxDelayMs: RUN_OWNER_RETRY_MAX_DELAY_MS,
    maxAttempts: Math.max(1, Math.floor(record.maxAttempts)),
    jitter: "equal",
  });
}

function isControllerManagedRetryError(error: unknown): boolean {
  return isRunnerInfrastructureRequeueError(error);
}

function runDispatchFailureMessage(error: unknown): string {
  const prefix = "opentofu run dispatch failed";
  if (error instanceof OpenTofuControllerError) {
    return `${prefix}: ${error.code}: ${redactErrorMessage(error.message)}`;
  }
  if (error instanceof Error) {
    return `${prefix}: ${error.name}: ${redactErrorMessage(error.message)}`;
  }
  return `${prefix}: ${typeof error}`;
}

function redactErrorMessage(message: string): string {
  return message
    .replace(/(?:secret|token|key|password)[^\\s"'`]+/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

function isRunStillDispatchable(
  status: RunStatus | undefined,
): status is InFlightRunStatus {
  return runIsInFlight(status);
}

function isTerminalOwnerStatus(status: RunOwnerStatus): boolean {
  return RUN_OWNER_PROGRESS_PHASE[status] === "settled";
}

function parseIsoMs(value: string, fallback: number): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function readJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  const value = await request.json();
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error("request body must be a JSON object");
}

function trimPath(pathname: string): string {
  return pathname.replace(/^\/+|\/+$/g, "");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

/**
 * Full-jittered exponential backoff (`5s -> 15s -> 45s`) for controller-managed
 * requeues so retries do not hammer an overloaded runner/DO at 0ms intervals.
 */
function controllerRequeueBackoffDelayMs(
  polls: number,
  random: () => number,
): number {
  const step = Math.max(0, Math.min(10, Math.floor(polls)));
  const cap = Math.min(
    RUN_OWNER_CONTROLLER_REQUEUE_MAX_DELAY_MS,
    RUN_OWNER_CONTROLLER_REQUEUE_BASE_DELAY_MS * 3 ** step,
  );
  const rawSample = random();
  const sample = Number.isFinite(rawSample)
    ? Math.min(1, Math.max(0, rawSample))
    : 0.5;
  return Math.max(
    RUN_OWNER_CONTROLLER_REQUEUE_MIN_JITTER_FLOOR_MS,
    Math.round(cap * sample),
  );
}
