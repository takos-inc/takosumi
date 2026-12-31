import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreUploadedState, workspaceForRun } from "../../../runner/lib/artifacts.ts";
import { keyedAppPlanRunId } from "../../../core/domains/deploy-control/app_execution_approval.ts";
import { sha256Digest } from "../../../core/shared/runtime/digest.ts";
import {
  confirmedCreateAuthority,
  confirmedCreateCopy,
  confirmedCreateKey,
  confirmedCreateGuestRequest,
  restoreConfirmedCreateCopy,
} from "../../../worker/src/confirmed-create-retry.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import { createOpenTofuRunnerRelayClass, LocalContainerRuntime } from "../../../worker/src/connection_run_relay.ts";
import { REMOTE_RUNNER_AUTH_HEADER, REMOTE_RUNNER_URL_HEADER } from "../../../worker/src/takoform_ephemeral_runner.ts";
import { StateArtifactCrypto } from "../../../worker/src/state_crypto.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const passphrase = "confirmed-create-retry-synthetic-passphrase-0123456789abcdef";
const workspaceId = "workspace_recovery";
const capsuleId = "capsule_recovery";
const failedApplyId = "apply_failed_initial_create";
const stateVersionId = "state_failed_initial_create";
const previousId = `plan_${"a".repeat(64)}`;
const planDigest = `sha256:${"b".repeat(64)}`;
const artifactDigest = `sha256:${"c".repeat(64)}`;
const targets = [
  { address: "edge_d1.database", uid: "resource_d1" },
  { address: "edge_kv.cache", uid: "resource_kv" },
  { address: "module.storage.edge_r2.assets", uid: "resource_r2" },
  { address: "edge_queue.jobs", uid: "resource_queue" },
  { address: "edge_worker.service", uid: "resource_worker" },
] as const;
type RestoreInput = Parameters<typeof restoreConfirmedCreateCopy>[0];
type Stamp = Record<string, unknown> & { targets: { address: string; uid: string }[] };

function originalState(): Uint8Array {
  const resources = targets.map((target) => {
    const parts = target.address.split(".");
    const name = parts.pop()!;
    const type = parts.pop()!;
    const module = parts.length ? parts.join(".") : undefined;
    return {
      ...(module ? { module } : {}), mode: "managed", type, name,
      provider: 'provider["registry.example/edge"]',
      instances: [{ status: "tainted", schema_version: 0,
        attributes: { id: target.uid, large_counter: "LARGE_INTEGER" }, sensitive_attributes: [] }],
    };
  });
  const state = { version: 4, terraform_version: "1.12.3", serial: 8,
    lineage: "synthetic-state-lineage", outputs: {}, resources };
  // This native integer exceeds JavaScript's exact numeric range.
  return encoder.encode(JSON.stringify(state, null, 2)
    .replaceAll('"LARGE_INTEGER"', "900719925474099312345") + "\n");
}

async function fixture(action: "plan" | "apply" = "plan") {
  const crypto = StateArtifactCrypto.fromEnv({ TAKOSUMI_SECRET_STORE_PASSPHRASE: passphrase });
  const original = originalState();
  const originalDigest = await sha256Digest(original);
  const id = await keyedAppPlanRunId({ actor: "account_owner", action: "rollback", workspaceId, capsuleId,
    stateVersionId, requireCurrentState: true,
    idempotencyKey: `install-retry:${failedApplyId}:after:${previousId}` });
  const scope: RestoreInput["scope"] = {
    workspaceId, subjectKind: "capsule", subjectId: capsuleId, environment: "staging",
    priorState: { generation: 1,
      stateRef: "apps/capsule_recovery/environments/staging/state-versions/00000001.tfstate.enc",
      digest: originalDigest, createdByRunId: failedApplyId },
  };
  const plan = {
    id, workspaceId, capsuleId, operation: "update",
    origin: { kind: "rollback", stateVersionId }, capsuleCurrentStateVersionId: stateVersionId,
    baseStateGeneration: 1, createdBy: "account_owner", runnerProfileId: "runner_profile",
    sourceSnapshotId: "snapshot_pinned", compatibilityReportId: "compatibility_pinned",
    ownershipEpoch: 2, appManagementEpoch: 3, capsuleExecutionAuthorityEpoch: 4,
    runnerAssignment: { appExecutionApproval: {
      action: "rollback", actor: "account_owner", workspaceId, capsuleId,
      ownershipEpoch: 2, appManagementEpoch: 3, baseStateGeneration: 1,
      currentStateVersionId: stateVersionId, runnerProfileId: "runner_profile",
      idempotentPlanRunId: id,
    } },
    planDigest, planArtifact: { digest: artifactDigest },
    planResourceChanges: [
      ...targets.map((target) => ({ address: target.address,
        type: target.address.split(".").at(-2)!, actions: ["no-op"] })),
      { address: "edge_worker.remaining", type: "edge_worker", actions: ["create"] },
    ],
  };
  const cancelledAt = Date.now() - 10_000;
  let previous: Record<string, unknown> = { ...plan, id: previousId, status: "cancelled",
    finishedAt: cancelledAt,
    auditEvents: [{ type: "plan.cancelled", at: cancelledAt,
      id: `${previousId}:plan.cancelled:${cancelledAt}` }] };
  let current: Record<string, unknown> = { ...plan, status: action === "plan" ? "running" : "succeeded" };
  const authority = await confirmedCreateAuthority("staging", scope, current);
  const now = Date.now();
  const stamp: Stamp = {
    format: "takosumi.confirmed-create-retry/v1", plan: id, previous: previousId,
    authority, original: originalDigest,
    copy: await sha256Digest(confirmedCreateCopy(original, targets)),
    evidence: await sha256Digest(encoder.encode("synthetic independent Host readback")),
    targets: targets.map((target) => ({ ...target })),
    issuedAt: now - 1_000, expiresAt: now + 30 * 60_000,
    ...(action === "apply" ? { apply: { digest: planDigest, artifact: artifactDigest } } : {}),
  };
  const key = confirmedCreateKey(id);
  const objects = new Map<string, Uint8Array>();
  const r2 = { reads: 0, async get(readKey: string) {
    this.reads++;
    const bytes = objects.get(readKey);
    return bytes ? { key: readKey, size: bytes.length,
      async arrayBuffer() { return Uint8Array.from(bytes).buffer; } } : null;
  } };
  const db = {
    reads: 0, primaryReads: 0, lastBindings: [] as unknown[], failRead: false, omitCurrent: false,
    withSession(mode: string) { assert.equal(mode, "first-primary"); this.primaryReads++; return this; },
    prepare(sql: string) {
      assert.match(sql, /FROM runs WHERE id IN \(\?, \?\)/u);
      const store = this;
      return { bind(...bindings: unknown[]) {
        store.lastBindings = bindings;
        return { async all() {
          store.reads++;
          return { success: !store.failRead,
            results: (store.omitCurrent ? [previous] : [previous, current]).map((entry) => ({
            id: entry.id, status: entry.status, run_json: JSON.stringify(entry),
          })) };
        } };
      } };
    },
  };
  async function publish() {
    const sealed = await crypto.seal(encoder.encode(JSON.stringify(stamp)));
    objects.set(key, sealed.ciphertext);
    return sealed.ciphertext;
  }
  await publish();
  const env = { TAKOSUMI_CONTROL_DB: db, TAKOSUMI_ENVIRONMENT: "staging",
    TAKOSUMI_SHARED_AUTH_ORIGIN: "https://app-staging.takosumi.com", R2_STATE: r2 } as unknown as RestoreInput["env"];
  const request: Record<string, unknown> = {
    planRun: current,
    ...(action === "apply" ? {
      applyRun: { id: "apply_recovery", planRunId: id, workspaceId, capsuleId },
      planArtifact: { digest: artifactDigest },
    } : {}),
  };
  const input: RestoreInput = { env, crypto, original, scope, action, reviewedPlanId: id, request };
  return { input, stamp, plan, r2, db, objects, key, publish,
    setPrevious(value: Record<string, unknown>) { previous = value; },
    setCurrent(value: Record<string, unknown>) { current = value; request.planRun = value; },
    get previous() { return previous; }, get current() { return current; } };
}

async function refused(input: RestoreInput) {
  await assert.rejects(restoreConfirmedCreateCopy(input), /Confirmed create recovery was refused/u);
}

test("sealed proof gives the same working copy to a new Plan and its matching Apply", async () => {
  const planned = await fixture("plan");
  const originalText = decoder.decode(planned.input.original);
  const ciphertext = planned.objects.get(planned.key)!;
  assert.equal(decoder.decode(ciphertext).includes(failedApplyId), false);
  const planCopy = await restoreConfirmedCreateCopy(planned.input);
  assert.equal(decoder.decode(planCopy).includes("900719925474099312345"), true);
  assert.equal(JSON.parse(decoder.decode(planCopy)).serial, 8 + targets.length);
  assert.equal(decoder.decode(planCopy).includes('"status": "tainted"'), false);
  assert.equal(decoder.decode(planned.input.original), originalText);
  assert.deepEqual(planned.db.lastBindings, [previousId, planned.plan.id, workspaceId, capsuleId]);
  assert.equal(planned.db.primaryReads, 1);

  const applied = await fixture("apply");
  const applyCopy = await restoreConfirmedCreateCopy(applied.input);
  assert.deepEqual(applyCopy, planCopy);
  assert.equal(applied.db.reads, 1);
  assert.equal(applied.db.primaryReads, 1);
});

test("the real guest verifies the uploaded copy for both Plan and Apply, without changing ledger identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "confirmed-create-guest-"));
  try {
    const workspace = { ...workspaceForRun("confirmed-guest"), restoredStatePath: join(dir, "restored.tfstate") };
    for (const action of ["plan", "apply"] as const) {
      const f = await fixture(action);
      const { scope } = f.input;
      const copy = await restoreConfirmedCreateCopy(f.input);
      const prior = scope.priorState!;
      const stateScope = { workspaceId, subject: { kind: "capsule", id: capsuleId },
        environment: scope.environment, generation: action === "plan" ? 1 : 2, priorState: { ...prior } };
      const request = { stateScope, priorState: { ...prior }, privateRunFiles: ["initial"] };
      const unchanged = JSON.stringify(request);
      const digest = await sha256Digest(copy);
      const guest = confirmedCreateGuestRequest(request, scope, digest);
      assert.equal(JSON.stringify(request), unchanged);
      request.privateRunFiles = ["refreshed"];
      const outbound = JSON.parse(JSON.stringify(guest()));
      assert.deepEqual(outbound.privateRunFiles, ["refreshed"]);
      assert.deepEqual(outbound.priorState, { ...prior, digest });
      assert.deepEqual(outbound.stateScope.priorState, { ...prior, digest });
      assert.equal(outbound.stateScope.generation, stateScope.generation);
      await writeFile(workspace.restoredStatePath, copy);
      await assert.rejects(restoreUploadedState(workspace, dir, request), /does not match/u);
      await restoreUploadedState(workspace, dir, outbound);
      assert.deepEqual(new Uint8Array(await readFile(join(dir, "terraform.tfstate"))), copy);
      const nestedOnly = confirmedCreateGuestRequest({ stateScope }, scope, digest)();
      assert.equal(Object.hasOwn(nestedOnly, "priorState"), false);
      await restoreUploadedState(workspace, dir, nestedOnly);
      await writeFile(workspace.restoredStatePath, f.input.original);
      await assert.rejects(restoreUploadedState(workspace, dir, outbound), /does not match/u);
      await restoreUploadedState(workspace, dir, request);
      for (const change of [{ stateRef: "wrong" }, { generation: 2 }, { createdByRunId: "other" },
        { digest }, { legacyDigestMissing: true }, { digest: undefined }]) {
        const altered = { ...prior, ...change };
        assert.throws(() => confirmedCreateGuestRequest({ ...request, priorState: altered }, scope, digest));
        assert.throws(() => confirmedCreateGuestRequest({ ...request,
          stateScope: { ...stateScope, priorState: altered } }, scope, digest));
      }
      assert.throws(() => confirmedCreateGuestRequest({ stateScope: { ...stateScope,
        subject: { kind: "capsule", id: "different" } } }, scope, digest));
      assert.throws(() => confirmedCreateGuestRequest(request, scope, prior.digest!));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the private compute relay preserves the approved job identity when projecting a working copy", async () => {
  const f = await fixture();
  const { original, scope } = f.input;
  const prior = scope.priorState!;
  const { ciphertext } = await StateArtifactCrypto.fromEnv({
    TAKOSUMI_SECRET_STORE_PASSPHRASE: passphrase,
  }).seal(original);
  const bucket = { async get(key: string) {
    return key === prior.stateRef ? {
      key, size: ciphertext.byteLength, customMetadata: {
        "takosumi-content-digest": prior.digest, "takosumi-run-id": prior.createdByRunId,
        "takosumi-generation": "1", "takosumi-ciphertext-length": String(ciphertext.length),
      },
      async arrayBuffer() { return Uint8Array.from(ciphertext).buffer; },
    } : f.r2.get(key);
  } };
  const envelope = {
    kind: "takosumi.opentofu-run@v1", runId: f.plan.id, action: "plan", requestedAt: new Date().toISOString(),
    request: { planRun: f.current, priorState: prior, stateScope: {
      workspaceId, subject: { kind: "capsule", id: capsuleId }, environment: scope.environment,
      generation: 1, stateRef: prior.stateRef, priorState: prior,
    } },
  };
  const route = "/v1/tasks/" + "a".repeat(64) + "/12345678-1234-4123-8123-123456789abc/relay";
  const job = route + "/runs/" + f.plan.id;
  let upload: Uint8Array | undefined;
  const posts: unknown[] = [];
  const binding = { async fetch(r: Request) {
    const path = new URL(r.url).pathname;
    if (path === route + "/healthz") return Response.json({ ok: true });
    if (path === job + "/artifacts/tfstate" && r.method === "PUT") {
      upload = new Uint8Array(await r.arrayBuffer());
      return Response.json({ ok: true });
    }
    if (path === job && r.method === "POST") {
      posts.push(await r.json());
      return Response.json({ status: "failed", exitCode: 1, errorCode: "fixture_stop" });
    }
    throw new Error("Unexpected guest call");
  } };
  const Runner = createOpenTofuRunnerRelayClass(LocalContainerRuntime);
  const relay = new Runner({ storage: {} } as ConstructorParameters<typeof Runner>[0], {
    ...f.input.env, R2_STATE: bucket, TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_EXECUTION_HOST: binding, TAKOSUMI_SECRET_STORE_PASSPHRASE: passphrase,
  } as unknown as CloudflareWorkerEnv);
  const result = await relay.fetch(new Request("https://opentofu-runner.internal/runs/" + f.plan.id, {
    method: "POST", headers: { "content-type": "application/json",
      [REMOTE_RUNNER_URL_HEADER]: "https://execution.internal" + route,
      [REMOTE_RUNNER_AUTH_HEADER]: "b".repeat(64) },
    body: JSON.stringify(envelope),
  }));
  assert.equal(result.status, 200);
  assert.deepEqual(upload, confirmedCreateCopy(original, targets));
  const projected = { ...prior, digest: await sha256Digest(upload!) };
  assert.deepEqual(posts, [{ ...envelope, request: { ...envelope.request, priorState: projected,
    stateScope: { ...envelope.request.stateScope, priorState: projected } } }]);
});

test("a terminal rejected read-only predecessor requires new approval and cannot authorize an ambiguous failure", async () => {
  const f = await fixture();
  const finishedAt = Date.now() - 5_000;
  const message = "runner failure (runner_rejected)";
  const previous = { ...f.previous, status: "failed", finishedAt, planDigest: undefined,
    planArtifact: undefined, planResourceChanges: undefined,
    diagnostics: [{ severity: "error", code: "runner_rejected", message }],
    auditEvents: [{ type: "plan.failed", id: previousId + ":plan.failed:" + finishedAt,
      at: finishedAt, data: { message } }] };
  f.setPrevious(previous);
  assert.deepEqual(await restoreConfirmedCreateCopy(f.input), confirmedCreateCopy(f.input.original, targets));
  for (const change of [{ status: "running" }, { planDigest }, { planArtifact: { digest: artifactDigest } },
    { planResourceChanges: f.plan.planResourceChanges }, { diagnostics: [] }, { auditEvents: [] },
    { autoApplyRequested: true }, { pendingAutoApplyRunId: "pending" }, { appliedApplyRunId: "applied" },
    { diagnostics: [{ severity: "error", code: "unknown", message }] }]) {
    f.setPrevious({ ...previous, ...change });
    await refused(f.input);
  }
  f.setPrevious(previous);
  f.setCurrent({ ...f.current, runnerAssignment: {} });
  await refused(f.input);
});

test("ordinary runs, other deployments and absent proof leave canonical State unchanged", async () => {
  const f = await fixture();
  assert.strictEqual(await restoreConfirmedCreateCopy({ ...f.input, action: "destroy" }), f.input.original);
  assert.strictEqual(await restoreConfirmedCreateCopy({ ...f.input,
    scope: { ...f.input.scope, subjectKind: "resource" } }), f.input.original);
  assert.strictEqual(await restoreConfirmedCreateCopy({ ...f.input,
    request: { planRun: { ...f.current, origin: undefined } } }), f.input.original);
  for (const env of [
    { ...f.input.env, TAKOSUMI_ENVIRONMENT: "production" },
    { ...f.input.env, TAKOSUMI_SHARED_AUTH_ORIGIN: "https://other.example" },
  ]) assert.strictEqual(await restoreConfirmedCreateCopy({ ...f.input, env }), f.input.original);
  assert.equal(f.r2.reads, 0);
  f.objects.delete(f.key);
  assert.strictEqual(await restoreConfirmedCreateCopy(f.input), f.input.original);
  assert.equal(f.db.reads, 0);
});

test("old cancellation and new Plan require exact primary audit and owner approval", async () => {
  for (const mutate of [
    (f: Awaited<ReturnType<typeof fixture>>) => f.setPrevious({ ...f.previous, status: "succeeded" }),
    (f: Awaited<ReturnType<typeof fixture>>) => f.setPrevious({ ...f.previous, auditEvents: [] }),
    (f: Awaited<ReturnType<typeof fixture>>) => f.setPrevious({ ...f.previous, appliedApplyRunId: "apply_other" }),
    (f: Awaited<ReturnType<typeof fixture>>) => f.setCurrent({ ...f.current, status: "cancelled" }),
    (f: Awaited<ReturnType<typeof fixture>>) => f.setCurrent({ ...f.current, runnerAssignment: undefined }),
    (f: Awaited<ReturnType<typeof fixture>>) => f.setCurrent({ ...f.current, ownershipEpoch: 99 }),
  ]) {
    const f = await fixture();
    mutate(f);
    await refused(f.input);
  }
  for (const failure of ["failRead", "omitCurrent"] as const) {
    const f = await fixture();
    f.db[failure] = true;
    await refused(f.input);
  }
});

test("expiry, old State, wrong UID, wrong scope and ciphertext tamper refuse", async () => {
  for (const mutate of [
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.expiresAt = Date.now() - 1; },
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.original = `sha256:${"f".repeat(64)}`; },
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.copy = `sha256:${"f".repeat(64)}`; },
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.targets[0]!.uid = "resource_other"; },
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.targets[0]!.address = "edge_d1.other"; },
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.plan = previousId; },
    (f: Awaited<ReturnType<typeof fixture>>) => { f.stamp.previous = f.plan.id; },
  ]) {
    const f = await fixture();
    mutate(f);
    await f.publish();
    await refused(f.input);
  }
  const f = await fixture();
  await refused({ ...f.input, scope: { ...f.input.scope, subjectId: "capsule_other" } });
  await refused({ ...f.input, scope: { ...f.input.scope, environment: "production" } });
  // A different Plan has no reserved proof and takes the ordinary path.
  assert.strictEqual(await restoreConfirmedCreateCopy({ ...f.input, reviewedPlanId: previousId }),
    f.input.original);
  await refused({ ...f.input, original: encoder.encode(decoder.decode(f.input.original) + " ") });
  const bytes = f.objects.get(f.key)!;
  const corrupt = Uint8Array.from(bytes);
  corrupt[corrupt.length - 1] ^= 1;
  f.objects.set(f.key, corrupt);
  await refused(f.input);
});

test("working copy preserves large integers and refuses unlisted or nested taint", () => {
  const original = originalState();
  const copy = confirmedCreateCopy(original, targets);
  assert.equal(decoder.decode(copy).includes("900719925474099312345"), true);
  assert.equal(decoder.decode(copy).includes('"status": "tainted"'), false);
  assert.throws(() => confirmedCreateCopy(original, targets.slice(1)), /State does not match/u);
  assert.throws(() => confirmedCreateCopy(original, [...targets, { address: "edge_d1.missing", uid: "missing" }]),
    /State does not match/u);
  const nested = decoder.decode(original).replace('"id": "resource_d1",',
    '"id": "resource_d1",\n            "status": "tainted",');
  assert.throws(() => confirmedCreateCopy(encoder.encode(nested), targets), /State does not match/u);
});

test("Apply refuses until the exact saved Plan is independently attached to its proof", async () => {
  const f = await fixture("apply");
  delete f.stamp.apply;
  await f.publish();
  await refused(f.input);
  const planned = await fixture("plan");
  planned.stamp.apply = { digest: planDigest, artifact: artifactDigest };
  await planned.publish();
  await refused(planned.input);
  const applied = await fixture("apply");
  for (const applyRun of [
    { id: "apply_recovery", planRunId: previousId, workspaceId, capsuleId },
    { id: "apply_recovery", planRunId: applied.plan.id, workspaceId: "other", capsuleId },
    { id: "apply_recovery", planRunId: applied.plan.id, workspaceId, capsuleId: "other" },
  ]) await refused({ ...applied.input, request: { ...applied.input.request as object, applyRun } });
  await refused({ ...applied.input, request: {
    ...applied.input.request as object, applyRun: undefined,
  } });
});

test("Apply admits only protected no-op and unrelated create actions", async () => {
  const f = await fixture("apply");
  assert.deepEqual(await restoreConfirmedCreateCopy(f.input), confirmedCreateCopy(f.input.original, targets));
  for (const changes of [
    f.plan.planResourceChanges.slice(1),
    f.plan.planResourceChanges.map((item, index) => index === 0 ? { ...item, actions: ["delete", "create"] } : item),
    f.plan.planResourceChanges.map((item, index) => index === 0 ? { ...item, actions: ["create"] } : item),
    f.plan.planResourceChanges.map((item, index) => index === 0 ? { ...item, actions: ["update"] } : item),
    f.plan.planResourceChanges.map((item, index) => index === 5 ? { ...item, actions: ["delete"] } : item),
    f.plan.planResourceChanges.map((item, index) => index === 0 ? { ...item, importing: true } : item),
  ]) {
    f.setCurrent({ ...f.current, planResourceChanges: changes });
    await refused(f.input);
  }
  f.setCurrent({ ...f.plan, status: "succeeded", planDigest: `sha256:${"d".repeat(64)}` });
  await refused(f.input);
  f.setCurrent({ ...f.plan, status: "succeeded", planArtifact: { digest: `sha256:${"e".repeat(64)}` } });
  await refused(f.input);
});
