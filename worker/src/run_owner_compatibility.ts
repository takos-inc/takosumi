import type { CreateTakosumiServiceOptions } from "../../core/bootstrap.ts";
import type { OpenTofuRunnerExecutorRegistry } from "../../core/domains/deploy-control/mod.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import type { CloudflareWorkerEnv, D1Database } from "./bindings.ts";
import { RUNNER_ARTIFACT_LIMIT_DEFAULTS, type ContainerHostContext } from "./connection_run_relay.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";

type Read = NonNullable<CreateTakosumiServiceOptions["readOwnedCustomerCompatibility"]>;
type Inspection = Parameters<Read>[0];
type Store = Pick<OpenTofuControlStore, "getCompatibilityCheckRun" | "getRunnerProfile" | "getSourceSnapshot">;
type Claim = () => Promise<void>;
export type InspectionStorage = Pick<ContainerHostContext["storage"], "put"> &
  Partial<Pick<ContainerHostContext["storage"], "transaction" | "sync">>;
type OwnerRead = (input: Inspection, claim: Claim) => ReturnType<Read>;
const origin = "https://opentofu-run-owner";
export const INSPECTION_PATH = "/inspect-source";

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

/** Only identities cross this private binding. The request cannot choose a
 * profile, image, source URI, module, grant, provider policy or credentials. */
export function customerCompatibilityReader(env: Pick<CloudflareWorkerEnv, "RUN_OWNER">): Read {
  return async (input) => {
    const ns = env.RUN_OWNER;
    if (!ns || !valid(input)) reject();
    const response = await ns.get(ns.idFromName(input.runId)).fetch(new Request(origin + INSPECTION_PATH, {
      method: "POST", redirect: "manual", headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }));
    if (response.status !== 200 || response.redirected ||
      response.headers.get("content-type")?.split(";")[0] !== "application/json") {
      await response.body?.cancel().catch(() => {});
      reject();
    }
    const bytes = await readBoundedResponseBytes(response, "runner_response", RUNNER_ARTIFACT_LIMIT_DEFAULTS.runnerResponse);
    const files: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(files) || !files.every(file => file && typeof file.path === "string" &&
      typeof file.text === "string" && Object.keys(file).sort().join() === "path,text")) reject();
    return files;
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


// One synchronous, read-only job. The original SourcesService owns report
// settlement. Do not schedule an alarm, issue a second launch after a lost
// response, or persist the lease token or source files in this object.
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
    const owner = { kind: "takosumi.opentofu-run-owner@v1", action: "compatibility_check",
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
