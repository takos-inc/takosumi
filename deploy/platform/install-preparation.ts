import type {
  InstallPreparationInput,
  InstallPreparationPort,
  InstallPreparationStatus,
} from "../../accounts/service/src/control/shared.ts";
import type { HostedFederatedGrantRef } from "../accounts-cloudflare/src/accounts-federated-assertion.ts";
import type { DurableObjectNamespace } from "../../worker/src/bindings.ts";
import {
  GIT_INSTALL_PLAN_RECONCILE_LEASE_MS,
  GIT_INSTALL_PREPARATION_WINDOW_MS,
} from "../../core/domains/install-plans/store.ts";

// No session cookie, access token, user input or credentials cross this port.
// The private issuer must re-authenticate this non-bearer grant reference on
// every turn. Each distinct install gets its own alarm and storage keyspace.
export const INSTALL_OWNER_PREFIX = "store-install:v1:";
const KEY = "preparation";
const START_WINDOW = 60_000;
const WATCHDOG = GIT_INSTALL_PLAN_RECONCILE_LEASE_MS + 5_000;
const validInstallPlan = (id: unknown): id is string =>
  typeof id === "string" && /^gip_[a-zA-Z0-9]{16}$/u.test(id);
const validRevisionPlan = (id: unknown): id is string =>
  typeof id === "string" && /^grp_[a-f0-9]{16}$/u.test(id);
const validPreparationPlan = (id: unknown): id is string =>
  validInstallPlan(id) || validRevisionPlan(id);

export interface PreparationWork extends InstallPreparationInput, HostedFederatedGrantRef {
  readonly origin: string;
}

type Work = {
  readonly work: PreparationWork;
  readonly turn: number;
  readonly due: number;
  readonly inFlight?: true;
};
type Closed = {
  readonly closedUntil: number;
  readonly installPlanId: string;
  readonly subject: string;
  readonly outcome: "finished" | "paused" | "unknown";
};
type RecordState = Work | Closed;

interface Transaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | void>;
  setAlarm(at: number): Promise<void>;
}

export interface PreparationStorage {
  get<T>(key: string): Promise<T | undefined>;
  transaction<T>(apply: (tx: Transaction) => Promise<T>): Promise<T>;
}

interface PreparationStub {
  startReviewedInstall(job: PreparationWork): Promise<InstallPreparationStatus>;
  readReviewedInstall(installPlanId: string, subject: string): Promise<InstallPreparationStatus>;
}

function validGrant(ref: HostedFederatedGrantRef) {
  return typeof ref.subject === "string" && /^tsub_[A-Za-z0-9_-]{1,123}$/u.test(ref.subject) &&
    typeof ref.sid === "string" && /^hsid_[A-Za-z0-9_-]{43}$/u.test(ref.sid);
}

function validWork(job: PreparationWork, origin: string, matches: (id: string) => boolean) {
  return !!job && typeof job === "object" &&
    Object.keys(job).sort().join(",") === "createdAt,installPlanId,origin,requestDigest,sid,subject" &&
    job.origin === origin && validGrant(job) && validPreparationPlan(job.installPlanId) && matches(job.installPlanId) &&
    typeof job.requestDigest === "string" && /^sha256:[a-f0-9]{64}$/u.test(job.requestDigest) &&
    typeof job.createdAt === "string" && Number.isFinite(Date.parse(job.createdAt)) &&
    new Date(job.createdAt).toISOString() === job.createdAt;
}

export function installPreparationPort(
  ns: DurableObjectNamespace, origin: string, grant: HostedFederatedGrantRef,
): InstallPreparationPort {
  const call = async (
    id: string, invoke: (stub: PreparationStub) => Promise<InstallPreparationStatus>,
  ): Promise<InstallPreparationStatus> => {
    if (!validGrant(grant) || !validPreparationPlan(id)) return "unknown";
    try {
      const name = INSTALL_OWNER_PREFIX + id;
      const stub = ns.get(ns.idFromName(name)) as unknown as PreparationStub;
      const status = await invoke(stub);
      return status === undefined || status === "active" || status === "paused" || status === "unknown"
        ? status : "unknown";
    } catch {
      // An unanswered RPC does not tell us whether the owner committed.
      return "unknown";
    }
  };
  return {
    start: (input) => call(input.installPlanId, stub => stub.startReviewedInstall({
      ...input, origin, subject: grant.subject, sid: grant.sid,
    })),
    status: (id) => call(id, stub => stub.readReviewedInstall(id, grant.subject)),
  };
}

export type PreparationAdvance = (work: PreparationWork, deadline: number) =>
  Promise<"pending" | "finished" | "paused" | "unknown">;

// The coordinator remains the only writer of application state. This owner
// holds a short-lived wake-up and the reference needed to recheck its caller.
export function installPreparationOwner(
  storage: PreparationStorage, origin: string, matches: (id: string) => boolean,
  advance: PreparationAdvance, now: () => number = Date.now,
) {
  async function close(tx: Transaction, work: PreparationWork, outcome: Closed["outcome"]) {
    // A late duplicate start must not revive a paused or completed job. Drop
    // the grant immediately; retain only a bounded outcome until the last
    // possible coordinator lease expires.
    const closedUntil = Date.parse(work.createdAt) + GIT_INSTALL_PREPARATION_WINDOW_MS +
      GIT_INSTALL_PLAN_RECONCILE_LEASE_MS;
    if (now() < closedUntil) {
      await tx.put<Closed>(KEY, { closedUntil, installPlanId: work.installPlanId,
        subject: work.subject, outcome });
      await tx.setAlarm(closedUntil);
    } else {
      await tx.delete(KEY);
    }
  }

  return {
    async start(job: PreparationWork): Promise<InstallPreparationStatus> {
      if (!validWork(job, origin, matches)) return "unknown";
      const created = Date.parse(job.createdAt);
      return storage.transaction(async tx => {
        const row = await tx.get<RecordState>(KEY);
        if (row) {
          if ("closedUntil" in row) return;
          return row.work.subject === job.subject && row.work.sid === job.sid &&
            row.work.installPlanId === job.installPlanId && row.work.requestDigest === job.requestDigest &&
            row.work.createdAt === job.createdAt ? "active" : "unknown";
        }
        const time = now();
        if (time < created || time >= created + START_WINDOW) return;
        await tx.put<Work>(KEY, { work: job, turn: 0, due: time });
        await tx.setAlarm(time);
        return "active";
      });
    },
    async status(id: string, subject: string): Promise<InstallPreparationStatus> {
      if (!validPreparationPlan(id) || !matches(id)) return "unknown";
      const row = await storage.get<RecordState>(KEY);
      if (!row) return;
      if ("closedUntil" in row) return row.installPlanId === id && row.subject === subject
        ? row.outcome === "finished" ? undefined : row.outcome : "unknown";
      return row.work.installPlanId === id && row.work.subject === subject ? "active" : "unknown";
    },
    async alarm(): Promise<void> {
      const claim = await storage.transaction(async tx => {
        const row = await tx.get<RecordState>(KEY);
        if (!row) return;
        const time = now();
        if ("closedUntil" in row) {
          if (time < row.closedUntil) await tx.setAlarm(row.closedUntil);
          else await tx.delete(KEY);
          return;
        }
        if (!validWork(row.work, origin, matches)) {
          await tx.delete(KEY);
          return;
        }
        const deadline = Date.parse(row.work.createdAt) + GIT_INSTALL_PREPARATION_WINDOW_MS;
        if (time >= deadline) return close(tx, row.work, "unknown");
        if (time < row.due) {
          await tx.setAlarm(row.due);
          return;
        }
        // A revision reconcile may legitimately take longer than the account
        // lease. Never let its watchdog overtake a healthy call. Install
        // preparations retain the existing 35s fail-closed watchdog.
        if (row.inFlight) {
          if (!validRevisionPlan(row.work.installPlanId)) return close(tx, row.work, "unknown");
          await tx.setAlarm(deadline);
          return;
        }
        const watchdog = validRevisionPlan(row.work.installPlanId) ? deadline : time + WATCHDOG;
        const next = { work: row.work, turn: row.turn + 1, due: watchdog, inFlight: true as const };
        await tx.put<Work>(KEY, next);
        await tx.setAlarm(next.due);
        return { ...next, deadline };
      });
      if (!claim) return;
      // Never replay an uncertain command here. Only an affirmative pending
      // result authorizes another turn. Failure returns control to the owner.
      const state = await advance(claim.work, claim.deadline).catch(() => "unknown" as const);
      await storage.transaction(async tx => {
        const row = await tx.get<RecordState>(KEY);
        if (!row || "closedUntil" in row || !row.inFlight || row.turn !== claim.turn) return;
        const time = now();
        if (state !== "pending" || time >= claim.deadline) return close(tx, row.work,
          time >= claim.deadline || state === "pending" ? "unknown" : state);
        const due = Math.min(time + Math.min(5_000, 500 * row.turn), claim.deadline);
        await tx.put<Work>(KEY, { work: row.work, turn: row.turn, due });
        await tx.setAlarm(due);
      });
    },
  };
}
