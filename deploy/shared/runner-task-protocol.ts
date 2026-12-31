import type { ConnectionRunnerInvocation } from "../../core/domains/deploy-control/connection_runner.ts";

export type RunnerTaskPhase = "plan" | "apply" | "destroy" | "source_sync" | "compatibility_check";
export type RunnerTaskTicket = Readonly<{
  profileId: string;
  imageDigest: string;
  runId: string;
  planRunId: string;
  phase: RunnerTaskPhase;
  expiresAt: number;
  approvalDigest: string;
}>;

const digest = /^sha256:[a-f0-9]{64}$/u;
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const ticketKeys = "approvalDigest,expiresAt,imageDigest,phase,planRunId,profileId,runId";
const phases: readonly string[] = ["plan", "apply", "destroy", "source_sync", "compatibility_check"];
export const RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER =
  "x-takosumi-provider-lock-restore-digest";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
export function sourceTaskPhase(phase: RunnerTaskPhase): boolean {
  return phase === "source_sync" || phase === "compatibility_check";
}

export function validRunnerTaskSourceInvocation(input: ConnectionRunnerInvocation): boolean {
  if (input.phase === "source_sync") {
    return !!(input.sourceId && input.sourceUrl && input.sourceRef && input.sourcePath &&
      input.sourceArchiveRef && input.planRunId === input.runId);
  }
  if (input.phase === "compatibility_check") {
    return !!(input.sourceId && input.sourceSnapshotId && input.sourceArchiveRef &&
      input.sourceArchiveDigest && digest.test(input.sourceArchiveDigest) && input.modulePath &&
      typeof input.requireProviderMirror === "boolean" && input.planRunId === input.runId &&
      (input.installPlanId === undefined) !== (input.ownershipEpoch === undefined));
  }
  return false;
}

export function validRunnerTaskTicket(
  value: unknown,
  policy: Readonly<{ profileId: string; imageDigest: string; now: number }>,
): value is RunnerTaskTicket {
  return record(value) && Object.keys(value).sort().join() === ticketKeys &&
    value.profileId === policy.profileId && value.imageDigest === policy.imageDigest &&
    typeof value.approvalDigest === "string" && digest.test(value.approvalDigest) &&
    typeof value.runId === "string" && id.test(value.runId) &&
    typeof value.planRunId === "string" && id.test(value.planRunId) &&
    typeof value.phase === "string" && phases.includes(value.phase) &&
    ["plan", "source_sync", "compatibility_check"].includes(value.phase) ===
      (value.runId === value.planRunId) &&
    typeof value.expiresAt === "number" && Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt > policy.now && value.expiresAt <= policy.now + 900_000;
}

/** The path starts after `/v1/tasks/{invocationDigest}/relay`. */
export function runnerTaskRoute(
  ticket: RunnerTaskTicket, path: string, method: string,
): "ready" | "submit" | "read" | "prepare" | undefined {
  if (method === "GET" && path === "/healthz") return "ready";
  const match = /^\/runs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/.*)?$/u.exec(path);
  if (!match) return undefined;
  const target = match[1]!;
  if (ticket.phase === "plan" || sourceTaskPhase(ticket.phase)) {
    if (ticket.runId !== ticket.planRunId || target !== ticket.runId) return undefined;
  } else if (target !== ticket.runId && target !== ticket.planRunId) return undefined;
  const suffix = match[2] ?? "";
  if (method === "POST" && suffix === "") return "submit";
  if (ticket.phase === "source_sync")
    return method === "GET" && suffix === "/artifacts/source-archive" ? "read" : undefined;
  if (ticket.phase === "compatibility_check")
    return method === "PUT" && suffix === "/source-archive/restore" ? "prepare" : undefined;
  if (method === "GET" && /^\/artifacts\/(tfplan|tfplan-json|tf-lockfile|tfstate)$/u.test(suffix)) return "read";
  if ((ticket.phase === "apply" || ticket.phase === "destroy") && method === "PUT" &&
    suffix === "/provider-lockfile/restore") return "prepare";
  if (method === "PUT" && ["/source-archive/restore", "/artifacts/tfplan", "/artifacts/tfstate"].includes(suffix)) return "prepare";
  if (method === "POST" && suffix === "/plan-state-metadata" && ticket.phase !== "plan") return "prepare";
  return undefined;
}

export function runnerTaskJobMatches(
  ticket: RunnerTaskTicket, path: string, value: unknown, approved?: ConnectionRunnerInvocation,
): boolean {
  if (!record(value) || !record(value.request) ||
    value.kind !== "takosumi.opentofu-run@v1" ||
    (value.runId !== ticket.runId && value.runId !== ticket.planRunId) ||
    path !== `/runs/${value.runId}` ||
    !onlyKeys(value, ["kind", "action", "runId", "requestedAt", "request"])) return false;
  const job = value.request;
  if (sourceTaskPhase(ticket.phase))
    return value.runId === ticket.runId && sourceJobMatches(ticket, value.action, job, approved);
  return appJobMatches(ticket, value.action, job);
}

/** The private host forwards a marker only for a reviewed object-backed lock. */
export function reviewedProviderLockDigest(envelope: unknown): string | undefined | null {
  if (!record(envelope) || !record(envelope.request) || !record(envelope.request.planRun)) return null;
  const plan = envelope.request.planRun;
  const artifact = plan.providerLockArtifact;
  if (artifact === undefined) return undefined;
  if (artifact === null) return plan.providerLockDigest === undefined ? undefined : null;
  if (!record(artifact) || artifact.kind !== "object-storage" || typeof artifact.digest !== "string" ||
    !digest.test(artifact.digest) || plan.providerLockDigest !== artifact.digest) return null;
  return artifact.digest;
}

/** Guest workspace is Plan-scoped unless private Run files require Apply-scoping. */
export function runnerTaskGuestRunId(
  ticket: RunnerTaskTicket, job: Record<string, unknown>,
): string | undefined {
  if (ticket.phase !== "apply" && ticket.phase !== "destroy") return ticket.runId;
  const files = job.privateRunFiles;
  if (files !== undefined && !Array.isArray(files)) return undefined;
  return Array.isArray(files) && files.length > 0 ? ticket.runId : ticket.planRunId;
}

function appJobMatches(ticket: RunnerTaskTicket, action: unknown, job: Record<string, unknown>): boolean {
  if (action !== ticket.phase || !record(job.planRun) || !record(job.runnerProfile)) return false;
  const plan = job.planRun;
  const profile = job.runnerProfile;
  if (!record(plan.runnerAssignment) || !record(profile.executionEvidenceAuthority) ||
    !record(profile.executionEvidenceAuthority.executorArtifact)) return false;
  return plan.id === ticket.planRunId && plan.runnerProfileId === ticket.profileId &&
    profile.id === ticket.profileId && plan.runnerAssignment.selfManaged === true &&
    plan.runnerAssignment.connectionBacked === true &&
    profile.executionEvidenceAuthority.executorArtifact.digest === ticket.imageDigest &&
    (ticket.phase === "plan" ? job.applyRun === undefined :
      record(job.applyRun) && job.applyRun.id === ticket.runId &&
      job.applyRun.planRunId === ticket.planRunId &&
      job.applyRun.runnerProfileId === ticket.profileId &&
      job.applyRun.operation === plan.operation &&
      (plan.operation === "destroy") === (ticket.phase === "destroy"));
}

function sameAllowedProviders(left: unknown, right: readonly string[] | undefined): boolean {
  return left === undefined ? right === undefined :
    Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => value === right[index]);
}

function sourceJobMatches(
  ticket: RunnerTaskTicket, action: unknown, job: Record<string, unknown>,
  approved: ConnectionRunnerInvocation | undefined,
): boolean {
  if (!approved || approved.phase !== ticket.phase || approved.runId !== ticket.runId ||
    approved.planRunId !== ticket.planRunId || approved.profileId !== ticket.profileId ||
    approved.imageDigest !== ticket.imageDigest || !approved.sourceId) return false;
  if (ticket.phase === "source_sync") {
    if (!approved.sourceUrl || !approved.sourceRef || !approved.sourcePath || !approved.sourceArchiveRef ||
      action !== "source_sync" || job.action !== "source_sync" || job.runId !== ticket.runId ||
      !onlyKeys(job, ["action", "runId", "source", "archiveRef", "reuseSnapshot", "credentials"]) ||
      !record(job.source) || !onlyKeys(job.source, ["url", "ref", "path"]) ||
      job.source.url !== approved.sourceUrl || job.source.ref !== approved.sourceRef ||
      job.source.path !== approved.sourcePath || job.archiveRef !== approved.sourceArchiveRef) return false;
    if (job.reuseSnapshot !== undefined) {
      if (!record(job.reuseSnapshot) ||
        !onlyKeys(job.reuseSnapshot, ["id", "resolvedCommit", "archiveRef", "archiveDigest", "archiveSizeBytes"]) ||
        typeof job.reuseSnapshot.archiveRef !== "string" ||
        typeof approved.sourceArchiveRef !== "string") return false;
      const scope = approved.sourceArchiveRef.split("/snapshots/")[0];
      if (!scope || !job.reuseSnapshot.archiveRef.startsWith(scope + "/snapshots/") ||
        typeof job.reuseSnapshot.archiveDigest !== "string" || !digest.test(job.reuseSnapshot.archiveDigest) ||
        typeof job.reuseSnapshot.id !== "string" || !id.test(job.reuseSnapshot.id) ||
        typeof job.reuseSnapshot.resolvedCommit !== "string" ||
        typeof job.reuseSnapshot.archiveSizeBytes !== "number" ||
        !Number.isSafeInteger(job.reuseSnapshot.archiveSizeBytes) || job.reuseSnapshot.archiveSizeBytes < 0) return false;
    }
    return job.credentials === undefined || (record(job.credentials) &&
      onlyKeys(job.credentials, ["env", "files"]) && record(job.credentials.env));
  }
  if (!approved.sourceSnapshotId || !approved.sourceArchiveRef || !approved.sourceArchiveDigest ||
    !approved.modulePath || typeof approved.requireProviderMirror !== "boolean" ||
    action !== (approved.requireProviderMirror ? "compatibility_check_mirror_only" : "compatibility_check") ||
    !onlyKeys(job, ["sourceArchive", "source", "allowedProviders"]) ||
    !record(job.sourceArchive) || !onlyKeys(job.sourceArchive, ["ref", "digest"]) ||
    job.sourceArchive.ref !== approved.sourceArchiveRef ||
    job.sourceArchive.digest !== approved.sourceArchiveDigest ||
    !record(job.source) || !onlyKeys(job.source, ["modulePath"]) ||
    (job.source.modulePath ?? ".") !== approved.modulePath) return false;
  return sameAllowedProviders(job.allowedProviders, approved.allowedProviders);
}

/** Verify the exact approved archive before forwarding a compatibility restore. */
export async function verifiedCompatibilityAttachment(
  request: Request, expectedDigest: string, maxBytes = 50 * 1024 * 1024,
): Promise<Uint8Array | undefined> {
  if (request.method !== "PUT" || !request.body || !digest.test(expectedDigest) ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 50 * 1024 * 1024) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (request.signal.aborted) return undefined;
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); return undefined; }
      chunks.push(value);
    }
  } catch { return undefined; }
  finally { reader.releaseLock(); }
  if (!total || request.signal.aborted) return undefined;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const actual = "sha256:" + Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
  return actual === expectedDigest ? bytes : undefined;
}
