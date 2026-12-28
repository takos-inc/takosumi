/**
 * An operator may reconcile accepted, independently confirmed creates for
 * ONE new Plan. The ledger's immutable State and the failed Run stay intact.
 * No request, provider or guest supplies a replacement State or an approval.
 */
import { sha256Digest, stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { keyedAppPlanRunId } from "../../core/domains/deploy-control/app_execution_approval.ts";
import { isDefinitiveReadOnlyRunnerRejectedPlan } from "../../core/domains/capsules/app_view.ts";
import type { PlanRun } from "@takosumi/internal/deploy-control-api";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import type { StateArtifactCrypto } from "./state_crypto.ts";

const format = "takosumi.confirmed-create-retry/v1";
const planId = /^plan_[0-9a-f]{64}$/u;
const sha = /^sha256:[0-9a-f]{64}$/u;
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxBytes = 32 * 1024;
type Row = Record<string, unknown>;
type Target = { readonly address: string; readonly uid: string };
type Scope = {
  workspaceId: string; subjectKind: string; subjectId: string; environment: string;
  priorState?: { generation: number; stateRef: string; digest?: string; createdByRunId: string };
};
type Stamp = {
  format: typeof format; plan: string; previous: string; authority: string;
  // evidence identifies the operator's private Host readback. It is an
  // audit reference, never a substitute for permission to publish a stamp.
  original: string; copy: string; evidence: string; targets: Target[];
  issuedAt: number; expiresAt: number;
  // A second, independent inspection of the newly saved Plan is required.
  apply?: { digest: string; artifact: string };
};
function check(value: unknown): asserts value {
  if (!value) throw new Error("Confirmed create recovery is unavailable");
}
function row(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}
function digest(value: unknown): value is string {
  return text(value) && sha.test(value);
}
function exact(value: Row, keys: string): boolean {
  return Object.keys(value).sort().join(",") === keys;
}
function parse(bytes: Uint8Array): Row {
  const value = JSON.parse(decoder.decode(bytes));
  check(row(value));
  return value;
}

function validate(stamp: Row, now: number): asserts stamp is Row & Stamp {
  check(exact(stamp, (stamp.apply ? "apply," : "") +
    "authority,copy,evidence,expiresAt,format,issuedAt,original,plan,previous,targets"));
  check(stamp.format === format && text(stamp.plan) && planId.test(stamp.plan) &&
    text(stamp.previous) && planId.test(stamp.previous) && stamp.previous !== stamp.plan &&
    [stamp.original, stamp.copy, stamp.evidence, stamp.authority].every(digest) &&
    typeof stamp.issuedAt === "number" && Number.isSafeInteger(stamp.issuedAt) &&
    typeof stamp.expiresAt === "number" && Number.isSafeInteger(stamp.expiresAt) &&
    stamp.issuedAt <= now && now < stamp.expiresAt && stamp.expiresAt - stamp.issuedAt <= 6 * 3600_000 &&
    Array.isArray(stamp.targets) && stamp.targets.length > 0 && stamp.targets.length <= 64);
  const names = new Set<string>(), ids = new Set<string>();
  for (const target of stamp.targets) {
    check(row(target) && exact(target, "address,uid") && text(target.address) && text(target.uid) &&
      /^(?:module\.[a-zA-Z_][\w-]*\.)*[a-zA-Z_][\w-]*\.[a-zA-Z_][\w-]*$/u.test(target.address) &&
      !names.has(target.address) && !ids.has(target.uid));
    names.add(target.address); ids.add(target.uid);
  }
  if (stamp.apply !== undefined) {
    check(row(stamp.apply) && exact(stamp.apply, "artifact,digest") &&
      digest(stamp.apply.digest) && digest(stamp.apply.artifact));
  }
}

/** This prefix belongs to the operator. It is never an artifact allocation. */
export function confirmedCreateKey(id: string): string {
  check(planId.test(id));
  return "operator/confirmed-creates/v1/" + id + ".json.enc";
}

/** The approval binds the exact execution destination, owner and immutable inputs. */
export async function confirmedCreateAuthority(deployment: string, scope: Scope, plan: Row): Promise<string> {
  const source = scope.priorState;
  check(text(deployment) && scope.subjectKind === "capsule" && source?.generation === 1 &&
    digest(source.digest) && text(source.createdByRunId) && text(source.stateRef) &&
    plan.workspaceId === scope.workspaceId && plan.capsuleId === scope.subjectId &&
    plan.operation === "update" && row(plan.origin) && plan.origin.kind === "rollback" &&
    text(plan.capsuleCurrentStateVersionId) && plan.origin.stateVersionId === plan.capsuleCurrentStateVersionId &&
    plan.baseStateGeneration === 1 && !plan.driftCheck && !plan.refreshOnly && !plan.autoApplyRequested &&
    [plan.createdBy, plan.runnerProfileId, plan.sourceSnapshotId, plan.compatibilityReportId].every(text) &&
    [plan.ownershipEpoch, plan.appManagementEpoch, plan.capsuleExecutionAuthorityEpoch].every(
      value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0));
  return stableJsonDigest({
    format, deployment, workspace: scope.workspaceId, capsule: scope.subjectId, environment: scope.environment,
    state: plan.capsuleCurrentStateVersionId, ref: source.stateRef, digest: source.digest,
    failed: source.createdByRunId, actor: plan.createdBy, ownerEpoch: plan.ownershipEpoch,
    managementEpoch: plan.appManagementEpoch, executionEpoch: plan.capsuleExecutionAuthorityEpoch,
    profile: plan.runnerProfileId, snapshot: plan.sourceSnapshotId, compatibility: plan.compatibilityReportId,
  });
}

/**
 * Restrict editing to the canonical v4 shape, plain managed singleton addresses
 * and their recorded UIDs. Change only the status lines and the native serial.
 * Keep the input text for every other byte, including integers beyond 2^53.
 */
export function confirmedCreateCopy(original: Uint8Array, targets: readonly Target[]): Uint8Array {
  try {
    const raw = decoder.decode(original);
    const state = parse(original);
    check(state.version === 4 && text(state.lineage) && typeof state.serial === "number" &&
      Number.isSafeInteger(state.serial) && state.serial >= 0 && Array.isArray(state.resources) &&
      targets.length > 0 && targets.length <= 64 && Number.isSafeInteger(state.serial + targets.length));
    const outstanding = new Map(targets.map(item => [item.address, item.uid]));
    check(outstanding.size === targets.length);
    for (const resource of state.resources) {
      check(row(resource) && text(resource.type) && text(resource.name) && Array.isArray(resource.instances));
      const address = (resource.module === undefined ? "" : resource.module + ".") +
        resource.type + "." + resource.name;
      for (const instance of resource.instances) {
        check(row(instance) && instance.deposed === undefined);
        if (instance.status !== "tainted") {
          check(instance.status === undefined && !outstanding.has(address));
          continue;
        }
        check(resource.mode === "managed" && resource.instances.length === 1 &&
          instance.index_key === undefined && row(instance.attributes) && text(instance.attributes.id) &&
          outstanding.get(address) === instance.attributes.id);
        outstanding.delete(address);
        delete instance.status;
      }
    }
    check(outstanding.size === 0);
    let removed = 0, bumped = 0;
    const nativeSerial = state.serial;
    state.serial += targets.length;
    const next = raw.replace(/^ +"status": "tainted",\n/gmu, () => { removed++; return ""; })
      .replace(/^  "serial": ([0-9]+),$/gmu, (_, serial) => {
        check(serial === String(nativeSerial));
        bumped++;
        return '  "serial": ' + state.serial + ',';
      });
    check(removed === targets.length && bumped === 1 &&
      JSON.stringify(JSON.parse(next)) === JSON.stringify(state));
    return new TextEncoder().encode(next);
  } catch {
    throw new Error("Confirmed create recovery State does not match");
  }
}

/**
 * Project only the request sent to the guest. Its restore check hashes the
 * uploaded bytes. The controller, admission, retry and persistence paths keep
 * the authenticated ledger descriptor. Capture only the replaced fields so
 * credentials refreshed before dispatch still reach the guest.
 */
export function confirmedCreateGuestRequest(
  request: unknown,
  scope: Scope,
  uploadedDigest: string,
): () => Row {
  const source = scope.priorState;
  check(source && digest(source.digest) && digest(uploadedDigest) && uploadedDigest !== source.digest &&
    row(request) && row(request.stateScope));
  const raw = request.stateScope;
  check(raw.workspaceId === scope.workspaceId && raw.environment === scope.environment &&
    row(raw.subject) && raw.subject.kind === scope.subjectKind && raw.subject.id === scope.subjectId);
  function project(value: unknown): Row {
    check(source && row(value) && value.digest === source.digest && value.legacyDigestMissing === undefined &&
      value.generation === source.generation && value.stateRef === source.stateRef &&
      value.createdByRunId === source.createdByRunId);
    return { ...value, digest: uploadedDigest };
  }
  const stateScope = { ...raw, priorState: project(raw.priorState) };
  const prior = request.priorState === undefined ? {} : { priorState: project(request.priorState) };
  return () => ({ ...request, ...prior, stateScope });
}

function verifySavedChanges(stamp: Stamp, plan: Row): void {
  check(stamp.apply && plan.planDigest === stamp.apply.digest && row(plan.planArtifact) &&
    plan.planArtifact.digest === stamp.apply.artifact && Array.isArray(plan.planResourceChanges));
  const remaining = new Set(stamp.targets.map(item => item.address));
  const seen = new Set<string>();
  for (const item of plan.planResourceChanges) {
    check(row(item) && text(item.address) && !seen.has(item.address) && text(item.type) &&
      !item.importing && !item.moved && !item.unverified && Array.isArray(item.actions) &&
      item.actions.length === 1 && (item.actions[0] === "no-op" || item.actions[0] === "create"));
    if (remaining.delete(item.address)) check(item.actions[0] === "no-op");
    seen.add(item.address);
  }
  check(remaining.size === 0);
}

/**
 * Read from a dedicated, operator-writable prefix of the private State bucket.
 * Objects are sealed using the installation's State key, never accepted from
 * an API request. A revoked approval is not cached. A missing one restores
 * the original; its earlier serial cannot satisfy a repaired saved Plan.
 */
export async function restoreConfirmedCreateCopy(input: {
  readonly env: Pick<CloudflareWorkerEnv, "TAKOSUMI_CONTROL_DB" | "TAKOSUMI_ENVIRONMENT" | "R2_STATE"> &
    { readonly TAKOSUMI_SHARED_AUTH_ORIGIN?: unknown };
  readonly crypto: Pick<StateArtifactCrypto, "open">;
  readonly original: Uint8Array;
  readonly scope: Scope;
  readonly action: string | undefined;
  readonly reviewedPlanId: string;
  readonly request: unknown;
}): Promise<Uint8Array> {
  const { env, scope, action, reviewedPlanId: id, request, original } = input;
  const source = scope.priorState;
  // Only the shared staging installation has an independently reviewed
  // Host confirmation procedure. No production or self-hosted enrollment.
  if (env.TAKOSUMI_ENVIRONMENT !== "staging" ||
    env.TAKOSUMI_SHARED_AUTH_ORIGIN !== "https://app-staging.takosumi.com" ||
    scope.subjectKind !== "capsule" || source?.generation !== 1 || !planId.test(id) ||
    (action !== "plan" && action !== "apply") || !env.R2_STATE ||
    !row(request) || !row(request.planRun) || !row(request.planRun.origin) ||
    request.planRun.origin.kind !== "rollback") return original;
  try {
    const key = confirmedCreateKey(id);
    const stored = await env.R2_STATE.get(key);
    if (!stored) return original;
    check(stored.key === key && stored.size > 0 && stored.size <= maxBytes);
    const ciphertext = new Uint8Array(await stored.arrayBuffer());
    check(ciphertext.length === stored.size);
    const stamp = parse(await input.crypto.open(ciphertext));
    validate(stamp, Date.now());
    const deployment = env.TAKOSUMI_ENVIRONMENT;
    const plan = request.planRun;
    check(text(deployment) && id === stamp.plan && plan.id === id &&
      stamp.original === source.digest && await sha256Digest(original) === stamp.original &&
      stamp.authority === await confirmedCreateAuthority(deployment, scope, plan) &&
      text(plan.createdBy) && text(plan.capsuleCurrentStateVersionId));
    check(await keyedAppPlanRunId({
      actor: plan.createdBy, action: "rollback", workspaceId: scope.workspaceId, capsuleId: scope.subjectId,
      stateVersionId: plan.capsuleCurrentStateVersionId, requireCurrentState: true,
      idempotencyKey: "install-retry:" + source.createdByRunId + ":after:" + stamp.previous,
    }) === id);
    // Require primary reads of the terminal predecessor and the new approved Run.
    // A tenant cannot issue an approval by controlling a runner payload.
    const database = env.TAKOSUMI_CONTROL_DB;
    const primary = "withSession" in database && typeof database.withSession === "function"
      ? database.withSession("first-primary") : database;
    const result = await primary.prepare(
      "SELECT id, status, run_json FROM runs WHERE id IN (?, ?) AND type = 'plan' " +
      "AND space_id = ? AND installation_id = ?",
    ).bind(stamp.previous, id, scope.workspaceId, scope.subjectId).all();
    check(result.success !== false && result.results?.length === 2);
    const persisted = (runId: string) => {
      const entry = result.results.find((item: Row) => item.id === runId);
      check(entry && textJson(entry.run_json));
      const record: unknown = JSON.parse(entry.run_json);
      check(row(record) && record.id === runId && record.status === entry.status);
      return record;
    };
    const previous = persisted(stamp.previous);
    const current = persisted(id);
    check(current.status === (action === "apply" ? "succeeded" : "running") &&
      await confirmedCreateAuthority(deployment, scope, previous) === stamp.authority &&
      await confirmedCreateAuthority(deployment, scope, current) === stamp.authority &&
      !previous.appliedApplyRunId && !previous.pendingAutoApplyRunId && Number.isSafeInteger(previous.finishedAt));
    if (previous.status === "cancelled") {
      check(Array.isArray(previous.auditEvents) && previous.auditEvents.some((event: unknown) =>
        row(event) && event.type === "plan.cancelled" && event.at === previous.finishedAt &&
        event.id === stamp.previous + ":plan.cancelled:" + previous.finishedAt));
    } else {
      check(isDefinitiveReadOnlyRunnerRejectedPlan(previous as unknown as PlanRun));
    }
    const assignment = current.runnerAssignment;
    const approval = row(assignment) ? assignment.appExecutionApproval : undefined;
    check(row(approval) && approval.action === "rollback" && approval.actor === plan.createdBy &&
      approval.capsuleId === scope.subjectId && approval.workspaceId === scope.workspaceId &&
      approval.ownershipEpoch === plan.ownershipEpoch && approval.appManagementEpoch === plan.appManagementEpoch &&
      approval.baseStateGeneration === 1 && approval.currentStateVersionId === plan.capsuleCurrentStateVersionId &&
      approval.runnerProfileId === plan.runnerProfileId && approval.idempotentPlanRunId === id);
    if (action === "apply") {
      check(row(request.applyRun) && request.applyRun.planRunId === id &&
        request.applyRun.workspaceId === scope.workspaceId && request.applyRun.capsuleId === scope.subjectId);
      verifySavedChanges(stamp, current);
      verifySavedChanges(stamp, plan);
      check(row(request.planArtifact) && request.planArtifact.digest === stamp.apply?.artifact);
    } else check(!stamp.apply);
    const copy = confirmedCreateCopy(original, stamp.targets);
    check(await sha256Digest(copy) === stamp.copy && Date.now() < stamp.expiresAt);
    return copy;
  } catch {
    // A database or JSON error can contain State or credentials.
    throw new Error("Confirmed create recovery was refused");
  }
}

function textJson(value: unknown): value is string {
  return typeof value === "string" && value.length !== 0;
}
