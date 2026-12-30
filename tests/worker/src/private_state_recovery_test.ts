import { exportOwnedState } from "../../../worker/src/owned-state-export.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { CloudflareD1OpenTofuControlStore } from "../../../core/adapters/storage/control-d1/store.ts";
import { createPrivateR2StateExportOperator, type PrivateStateExportApproval } from "../../../worker/src/private-state-export.ts";
import { expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { stableStringify } from "../../../core/adapters/source/digest.ts";
import { createLocalOperatorRecoveryFixture, recoveryApprovalWindow, seedOperatorRecovery } from "../../helpers/deploy-control/local_operator_recovery_fixture.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import type { ArtifactStorageUsagePort } from "../../../worker/src/artifact-storage-usage.ts";
import type { R2Bucket, R2Object, R2ObjectBody, R2PutOptions, D1Database } from "../../../worker/src/bindings.ts";
import { R2RecoveryStateArtifactStore } from "../../../worker/src/state_recovery_artifact_store.ts";
import { StateArtifactCrypto, digestBytes } from "../../../worker/src/state_crypto.ts";
import { createSignedStateRecoveryApprovalIssuer, createSignedStateRecoveryApprovalReader,
  type CurrentSignedStateRecoveryApprovalLookup } from "../../../worker/src/signed-state-recovery-approval.ts";
import { createPrivateStateRecoveryOperator, createPrivateR2StateRecoveryOperator,
  type PrivateStateStageApproval, type PrivateStateCommitApproval,
  type PrivateStateStageReceipt } from "../../../worker/src/private-state-recovery.ts";

type Digest = PrivateStateStageApproval["plaintextSha256"];
const STATE = new TextEncoder().encode('{"version":4,"serial":1,"lineage":"00000000-0000-0000-0000-000000000000","terraform_version":"1.12.3","outputs":{},"resources":[]}');
const KEY = "synthetic-private-worker-state-recovery-test-key-0123456789abcdef";
class Bucket implements R2Bucket {
  puts = 0;
  deletes = 0;
  readonly objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string>; contentType?: string }>();
  async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null, options?: R2PutOptions) {
    this.puts++;
    if (options?.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) return null;
    if (!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)) throw new Error("fixture bytes required");
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value.slice(0)) :
      new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    this.objects.set(key, { bytes, metadata: { ...options?.customMetadata }, contentType: options?.httpMetadata?.contentType });
    return this.head(key);
  }
  async head(key: string): Promise<R2Object | null> {
    const found = this.objects.get(key);
    return found ? { key, size: found.bytes.length, etag: "fixture", version: "fixture", uploaded: new Date(0),
      customMetadata: { ...found.metadata }, httpMetadata: { contentType: found.contentType } } : null;
  }
  async get(key: string): Promise<R2ObjectBody | null> {
    const head = await this.head(key);
    const bytes = this.objects.get(key)?.bytes.slice();
    return head && bytes ? { ...head, body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }),
      arrayBuffer: async () => bytes.slice().buffer } : null;
  }
  async list() { return { objects: await Promise.all([...this.objects.keys()].map(key => this.head(key) as Promise<R2Object>)), truncated: false }; }
  async delete(key: string) { this.deletes++; this.objects.delete(key); }
}

async function fixture(local?: Awaited<ReturnType<typeof createLocalOperatorRecoveryFixture>>, store?: CloudflareD1OpenTofuControlStore) {
  const f = local ?? await seedOperatorRecovery(store);
  const window = local?.profile ?? recoveryApprovalWindow();
  const bucket = new Bucket();
  const crypto = StateArtifactCrypto.fromEnv({ TAKOSUMI_SECRET_STORE_PASSPHRASE: KEY });
  const artifacts = new R2RecoveryStateArtifactStore({ bucket, crypto,
    allocator: new ObjectKeyArtifactReferenceAllocator(), capsules: f.store });
  const stage: PrivateStateStageApproval = {
    format: "takosumi.private-worker-state-recovery-approval/v1", purpose: "stage-initial-create-state",
    approvedOperatorId: "test-qualified-operator", selectedTargetId: "test-selected-target",
    workspaceId: f.seeded.workspace.id, capsuleId: f.seeded.capsule.id, environment: f.seeded.capsule.environment,
    failedApplyRunId: f.failed.id, recoveryRunId: "worker_private_recovery",
    sourceSnapshotId: f.seeded.snapshot.id, commandTimestamp: window.commandTimestamp, expiresAt: window.expiresAt,
    plaintextSha256: await digestBytes(STATE) as Digest, custodyEvidenceDigest: ("sha256:" + "c".repeat(64)) as Digest,
  };
  const approvals = new Map<string, unknown>([["stage-proof", stage]]);
  let reads = 0, opens = 0, now = Date.now();
  const hooks: { beforeRead?: (count: number) => Promise<void>; beforeOpen?: () => Promise<void> } = {};
  const selectedPort = { async readApprovedStateRecovery(input: { approvalRef: string; purpose: string; selectedTargetId: string }) {
    reads++;
    expect(input.selectedTargetId).toBe(stage.selectedTargetId);
    await hooks.beforeRead?.(reads);
    return approvals.get(input.approvalRef);
  } };
  const operator = createPrivateStateRecoveryOperator({ selectedTargetId: stage.selectedTargetId, approvals: selectedPort,
    now: () => now, openResources: async () => { opens++; await hooks.beforeOpen?.(); return { store: f.store, artifacts }; } });
  const issueCommit = (receipt: PrivateStateStageReceipt): PrivateStateCommitApproval => {
    const value: PrivateStateCommitApproval = { ...stage, purpose: "commit-staged-initial-create-state",
      artifactHandle: receipt.artifactHandle, encryptedDigest: receipt.encryptedDigest, evidenceDigest: receipt.evidenceDigest };
    approvals.set("commit-proof", value);
    return value;
  };
  return { ...f, bucket, crypto, artifacts, stage, approvals, selectedPort, operator, hooks, issueCommit,
    get reads() { return reads; }, get opens() { return opens; }, setNow(value: number) { now = value; } };
}

test("frozen D1 transfer pins the age recipient, rechecks consent and only reads R2", async () => {
  const database = new SqliteFakeD1();
  const store = new CloudflareD1OpenTofuControlStore(database);
  const f = await fixture(undefined, store);
  const staged = await f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE });
  f.issueCommit(staged);
  const result = await f.operator.commitRecoveryState({ approvalRef: "commit-proof" });
  if (result.status === "conflict") throw Error("fixture commit failed");
  const { workspaceId, capsuleId, environment, sourceSnapshotId, selectedTargetId, approvedOperatorId,
    recoveryRunId, plaintextSha256 } = f.stage;
  const identity = await generateIdentity();
  const approval: PrivateStateExportApproval = { format: "takosumi.private-worker-state-export/v1",
    purpose: "export-frozen-opentofu-state", approvalRef: "export-one", selectedTargetId, approvedOperatorId,
    ageRecipient: await identityToRecipient(identity), workspaceId, capsuleId, environment, managementEpoch: 2,
    stateVersionId: result.stateVersionId, createdByRunId: recoveryRunId, sourceSnapshotId, generation: 1,
    plaintextSha256, ...recoveryApprovalWindow() };
  let current: PrivateStateExportApproval | undefined = approval;
  let opens = 0;
  const operator = createPrivateR2StateExportOperator({ selectedTargetId,
    readCurrentApproval: async () => current, openBindings: () => {
      opens++;
      return { database, bucket: f.bucket, cryptoEnv: { TAKOSUMI_SECRET_STORE_PASSPHRASE: KEY } };
    } });
  const request = { approvalRef: approval.approvalRef };
  const denied = (value: unknown = request) => expect(operator.exportState(value)).rejects.toThrow("private_state_export_refused");
  await denied({ ...request, ageRecipient: approval.ageRecipient });
  await denied({ approvalRef: "commit-proof" });
  current = { ...approval, expiresAt: new Date(0).toISOString() };
  await denied();
  expect(opens).toBe(0);
  current = approval;
  const get = spyOn(f.bucket, "get");
  await denied();
  expect(get).not.toHaveBeenCalled();
  await store.beginWorkspaceDraining(workspaceId, { workspaceId, managementState: "active", managementEpoch: 1 });
  expect((await store.freezeWorkspaceManagementIfQuiescent({ workspaceId, managementState: "draining", managementEpoch: 2 })).status).toBe("frozen");
  const sealed = await operator.exportState(request);
  const recipient = new Decrypter();
  recipient.addIdentity(identity);
  expect(await recipient.decrypt(sealed)).toEqual(STATE);
  const other = new Decrypter();
  other.addIdentity(await generateIdentity());
  await expect(other.decrypt(sealed)).rejects.toThrow();
  const object = [...f.bucket.objects.values()][0]!;
  const run = object.metadata["takosumi-run-id"]!;
  object.metadata["takosumi-run-id"] = "foreign";
  await denied();
  object.metadata["takosumi-run-id"] = run;
  const original = Bucket.prototype.get.bind(f.bucket);
  get.mockImplementationOnce(async key => { current = undefined; return original(key); });
  await denied();
  expect(current).toBeUndefined();
  expect(f.bucket.puts).toBe(1);
  expect(f.bucket.deletes).toBe(0);
  expect((await store.getWorkspaceManagement(workspaceId))?.managementState).toBe("frozen");
  get.mockRestore();
});

test("owner export binds membership and login to the persisted app owner and rejects transfer back in flight", async () => {
  const database = new SqliteFakeD1();
  const store = new CloudflareD1OpenTofuControlStore(database);
  const f = await fixture(undefined, store);
  const { workspaceId, capsuleId, environment, sourceSnapshotId, selectedTargetId, approvedOperatorId,
    recoveryRunId, plaintextSha256 } = f.stage;
  const owners = new D1AppOwnershipStore(database, store);
  const owner = { capsuleId, ownerAccountId: "app_owner", ownershipEpoch: 0, managementEpoch: 0,
    managementState: "active" as const, storageRoot: (await store.getCapsuleStorageRoot(capsuleId))! };
  expect(await owners.initializeOwnershipIfMissing(owner)).toBeTrue();
  f.issueCommit(await f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE }));
  const result = await f.operator.commitRecoveryState({ approvalRef: "commit-proof" });
  if (result.status === "conflict") throw Error("fixture commit failed");
  await store.beginWorkspaceDraining(workspaceId, { workspaceId, managementState: "active", managementEpoch: 1 });
  expect((await store.freezeWorkspaceManagementIfQuiescent({ workspaceId, managementState: "draining", managementEpoch: 2 })).status).toBe("frozen");
  const identity = await generateIdentity();
  const approval: PrivateStateExportApproval = { format: "takosumi.private-worker-state-export/v1",
    purpose: "export-frozen-opentofu-state", approvalRef: "export-one", selectedTargetId, approvedOperatorId,
    ageRecipient: await identityToRecipient(identity), workspaceId, capsuleId, environment, managementEpoch: 2,
    stateVersionId: result.stateVersionId, createdByRunId: recoveryRunId, sourceSnapshotId, generation: 1,
    plaintextSha256, ...recoveryApprovalWindow() };
  const session = { accountId: owner.ownerAccountId, workspaceId, capsuleId,
    sessionProof: "sha256:" + "1".repeat(64), expiresAt: Date.now() + 60_000 };
  const consent = { approval, ownerAccountId: owner.ownerAccountId, ownershipEpoch: 0, sessionProof: session.sessionProof };
  let live: typeof session | null = session;
  let grant: typeof consent | undefined = consent;
  let opens = 0;
  let allowRelease = true;
  const run = (signal?: AbortSignal) => exportOwnedState({
    request: new Request("https://synthetic.invalid/account/state-export", { signal }),
    approvalRef: approval.approvalRef, selectedTargetId,
    readCurrentConsent: async () => grant,
    release: async value => allowRelease && !!grant && stableStringify(value) === stableStringify(grant),
    sessions: { readStateExportSession: async () => live },
    openBindings() { opens++; return { database, bucket: f.bucket, cryptoEnv: { TAKOSUMI_SECRET_STORE_PASSPHRASE: KEY } }; },
  });
  const deny = () => expect(run()).rejects.toThrow("private_state_export_refused");
  for (const invalid of [null, { ...session, accountId: "stranger" }, { ...session, capsuleId: "foreign" },
    { ...session, expiresAt: 0 }, { ...session, sessionProof: "sha256:" + "2".repeat(64) }]) {
    live = invalid;
    await deny();
  }
  expect(opens).toBe(0);
  live = { ...session, accountId: "workspace_admin" };
  grant = { ...consent, ownerAccountId: "workspace_admin" };
  const get = spyOn(f.bucket, "get");
  await deny();
  expect(get).not.toHaveBeenCalled();
  live = session;
  grant = consent;
  const recipient = new Decrypter();
  recipient.addIdentity(identity);
  expect(await recipient.decrypt(await run())).toEqual(STATE);
  const aborted = new AbortController();
  const original = Bucket.prototype.get.bind(f.bucket);
  get.mockImplementationOnce(async key => { aborted.abort(); return original(key); });
  await expect(run(aborted.signal)).rejects.toThrow("private_state_export_refused");
  allowRelease = false;
  await deny();
  allowRelease = true;
  get.mockImplementationOnce(async key => { live = null; return original(key); });
  await deny();
  live = session;
  get.mockImplementationOnce(async key => { grant = undefined; return original(key); });
  await deny();
  grant = consent;
  get.mockImplementationOnce(async key => {
    await owners.putOwnership({ ...owner, ownershipEpoch: 1, ownerAccountId: "second" }, 0);
    await owners.putOwnership({ ...owner, ownershipEpoch: 2 }, 1);
    return original(key);
  });
  await deny();
  expect((await owners.getOwnership(capsuleId))?.ownershipEpoch).toBe(2);
  expect(f.bucket.puts).toBe(1);
  expect(f.bucket.deletes).toBe(0);
  get.mockRestore();
});

async function use(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  await run(await fixture());
}

test("private operator stages immutable bytes and requires a separate qualified commit with exact replay", async () => {
  await use(async f => {
    const before = stableStringify(await f.store.getCapsule(f.stage.capsuleId));
    const staged = await f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE });
    expect(staged.purpose).toBe("staged-initial-create-state");
    expect("approvalRef" in staged).toBeFalse();
    expect(await f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).toEqual(staged);
    expect(f.bucket.puts).toBe(1);
    expect(stableStringify(await f.store.getCapsule(f.stage.capsuleId))).toBe(before);
    await expect(f.operator.commitRecoveryState({ approvalRef: "stage-proof" })).rejects.toThrow("private state recovery approval");
    f.approvals.set("receipt-is-not-approval", staged);
    await expect(f.operator.commitRecoveryState({ approvalRef: "receipt-is-not-approval" })).rejects.toThrow();
    expect(await f.store.getStateRecoveryRun(f.stage.recoveryRunId)).toBeUndefined();
    f.issueCommit(staged); // Explicit test authority action, never production issuance.
    const result = await f.operator.commitRecoveryState({ approvalRef: "commit-proof" });
    expect(result.status).toBe("committed");
    if (result.status === "conflict") throw new Error("fixture commit must succeed");
    expect(Object.keys(result).sort()).toEqual(["capsuleId", "recoveryRunId", "stateVersionId", "status"]);
    const run = await f.store.getStateRecoveryRun(f.stage.recoveryRunId);
    expect(run?.createdBy).toBe(f.stage.approvedOperatorId);
    expect((await f.store.getCapsule(f.stage.capsuleId))?.currentStateGeneration).toBe(1);
    expect((await f.store.getCapsule(f.stage.capsuleId))?.status).toBe("error");
    expect((await f.store.getApplyRun(f.stage.failedApplyRunId))?.status).toBe("failed");
    expect(await f.operator.commitRecoveryState({ approvalRef: "commit-proof" })).toEqual({ ...result, status: "replayed" });
    expect(f.bucket.puts).toBe(1);
    expect(f.bucket.deletes).toBe(0);
  });
});

test("private operator refuses absent or malformed qualified evidence before opening ledger or crypto", async () => {
  // This case specifically needs an authentic, incompatible local profile.
  const local = await createLocalOperatorRecoveryFixture();
  try {
    const f = await fixture(local);
    const mutations = [undefined, local.profile, true, { ...f.stage, format: "other" },
      { ...f.stage, purpose: "commit-staged-initial-create-state" }, { ...f.stage, role: "admin" },
      { ...f.stage, approvedOperatorId: "" }, { ...f.stage, selectedTargetId: "other" },
      { ...f.stage, expiresAt: new Date(0).toISOString() },
      { ...f.stage, commandTimestamp: new Date(Date.now() + 60_000).toISOString() },
      { ...f.stage, plaintextSha256: "bad" }, { ...f.stage, custodyEvidenceDigest: "bad" }];
    for (const value of mutations) {
      f.approvals.set("stage-proof", value);
      await expect(f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).rejects.toThrow();
      expect(f.opens).toBe(0);
    }
    f.approvals.set("stage-proof", f.stage);
    await expect(f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE, workspaceId: "caller-scope" })).rejects.toThrow();
    await expect(f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: new Uint8Array([1, 2]) })).rejects.toThrow();
    expect(f.opens).toBe(0);
    expect(f.bucket.puts).toBe(0);
  } finally {
    await rm(local.root, { recursive: true, force: true });
  }
});

test("private R2 composition refuses an unprepared schema without bootstrap writes", async () => {
  await use(async f => {
    const db = new SqliteFakeD1();
    const queries: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    const prepare = spyOn(db, "prepare").mockImplementation(query => {
      queries.push(query);
      return originalPrepare(query);
    });
    const exec = spyOn(db, "exec");
    try {
      const operator = createPrivateR2StateRecoveryOperator({ selectedTargetId: f.stage.selectedTargetId, approvals: f.selectedPort,
        openBindings: () => ({ database: db, bucket: f.bucket, cryptoEnv: { TAKOSUMI_SECRET_STORE_PASSPHRASE: KEY }, storageProfile: { kind: "oss-r2" } }) });
      await expect(operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).rejects.toThrow();
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.every(sql => /^\s*(SELECT|PRAGMA)\b/iu.test(sql))).toBeTrue();
      expect(exec).not.toHaveBeenCalled();
      expect(f.bucket.puts).toBe(0);
    } finally { prepare.mockRestore(); exec.mockRestore(); }
  });
});

test("private approval digest mismatch precedes metered retention preparation and acknowledgement", async () => {
  await use(async f => {
    const calls: string[] = [];
    const usage: ArtifactStorageUsagePort = {
      async readArtifactRetention() { throw new Error("not used"); },
      async prepareArtifactRetention() { calls.push("prepare"); return { operationRef: "test-retention", state: "pending" }; },
      async confirmArtifactRetention() { calls.push("confirm"); },
      async prepareArtifactRelease() { throw new Error("no delete"); },
      async confirmArtifactRelease() { throw new Error("no delete"); },
    };
    const artifacts = new R2RecoveryStateArtifactStore({ bucket: f.bucket, crypto: f.crypto, capsules: f.store,
      allocator: new ObjectKeyArtifactReferenceAllocator(), storageUsage: usage });
    const staged = await artifacts.stage({ workspaceId: f.stage.workspaceId, capsuleId: f.stage.capsuleId,
      environment: f.stage.environment, generation: 1, failedApplyRunId: f.stage.failedApplyRunId,
      recoveryRunId: f.stage.recoveryRunId, plaintextSha256: f.stage.plaintextSha256,
      custodyEvidenceDigest: f.stage.custodyEvidenceDigest, plaintext: STATE });
    const expected = { workspaceId: f.stage.workspaceId, capsuleId: f.stage.capsuleId,
      failedApplyRunId: f.stage.failedApplyRunId, recoveryRunId: f.stage.recoveryRunId,
      artifactHandle: staged.handle, plaintextSha256: f.stage.plaintextSha256,
      custodyEvidenceDigest: f.stage.custodyEvidenceDigest, encryptedDigest: staged.artifact.encryptedDigest,
      evidenceDigest: staged.artifact.evidenceDigest };
    calls.length = 0;
    const wrong = ("sha256:" + "f".repeat(64)) as Digest;
    for (const change of [{ plaintextSha256: wrong }, { custodyEvidenceDigest: wrong },
      { encryptedDigest: wrong }, { evidenceDigest: wrong }]) {
      await expect(artifacts.verify({ ...expected, ...change })).rejects.toThrow();
      expect(calls).toEqual([]);
    }
    expect(await artifacts.verify(expected)).toEqual(staged.artifact);
    expect(calls).toEqual(["prepare", "confirm"]);
    expect(f.bucket.puts).toBe(1);
  });
});

test("private stage snapshots caller bytes and rejects approval or current failure changes before publication", async () => {
  await use(async f => {
    const bytes = STATE.slice();
    const pending = f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: bytes });
    bytes.fill(0);
    const staged = await pending;
    expect(staged.plaintextSha256).toBe(f.stage.plaintextSha256);
    expect(f.bucket.puts).toBe(1);
  });
  await use(async f => {
    f.hooks.beforeRead = async count => {
      if (count === 2) f.approvals.set("stage-proof", { ...f.stage, approvedOperatorId: "different-operator" });
    };
    await expect(f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).rejects.toThrow();
    expect(f.opens).toBe(0);
    expect(f.bucket.puts).toBe(0);
  });
  await use(async f => {
    f.hooks.beforeOpen = async () => { await f.store.patchCapsule(f.stage.capsuleId, { status: "pending" }); };
    await expect(f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).rejects.toThrow();
    expect(f.bucket.puts).toBe(0);
  });
});

test("private commit binds snapshot and all artifact digests without writing on mismatch", async () => {
  await use(async f => {
    const staged = await f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE });
    const commit = f.issueCommit(staged);
    const write = spyOn(f.store, "commitRecoveredState");
    try {
      for (const change of [{ sourceSnapshotId: "other" }, { plaintextSha256: "sha256:" + "f".repeat(64) },
        { custodyEvidenceDigest: "sha256:" + "f".repeat(64) }, { encryptedDigest: "sha256:" + "f".repeat(64) },
        { evidenceDigest: "sha256:" + "f".repeat(64) }]) {
        f.approvals.set("commit-proof", { ...commit, ...change });
        await expect(f.operator.commitRecoveryState({ approvalRef: "commit-proof" })).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
        expect(f.bucket.puts).toBe(1);
        expect((await f.store.getCapsule(f.stage.capsuleId))?.currentStateGeneration).toBe(0);
      }
    } finally { write.mockRestore(); }
  });
});

test("private commit rechecks authority after artifact read and holds unknown acknowledgement to exact replay", async () => {
  await use(async f => {
    const staged = await f.operator.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE });
    f.issueCommit(staged);
    const originalVerify = f.artifacts.verify.bind(f.artifacts);
    const verify = spyOn(f.artifacts, "verify").mockImplementation(async input => {
      const result = await originalVerify(input);
      f.approvals.delete("commit-proof");
      return result;
    });
    const write = spyOn(f.store, "commitRecoveredState");
    try {
      await expect(f.operator.commitRecoveryState({ approvalRef: "commit-proof" })).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
    } finally { verify.mockRestore(); write.mockRestore(); }
    f.issueCommit(staged);
    const originalCommit = f.store.commitRecoveredState.bind(f.store);
    const commit = spyOn(f.store, "commitRecoveredState").mockImplementation(async input => {
      const result = await originalCommit(input);
      f.approvals.delete("commit-proof");
      return result;
    });
    try { await expect(f.operator.commitRecoveryState({ approvalRef: "commit-proof" })).rejects.toThrow(); }
    finally { commit.mockRestore(); }
    expect((await f.store.getCapsule(f.stage.capsuleId))?.currentStateGeneration).toBe(1);
    f.issueCommit(staged);
    expect((await f.operator.commitRecoveryState({ approvalRef: "commit-proof" })).status).toBe("replayed");
    expect(f.bucket.puts).toBe(1);
  });
});

test("private R2 composition cannot downgrade missing key or selected storage profile to bootstrap access", async () => {
  await use(async f => {
    let dbReads = 0;
    const db = new Proxy({} as D1Database, { get() { dbReads++; throw new Error("unexpected database access"); } });
    const missingKey = createPrivateR2StateRecoveryOperator({ selectedTargetId: f.stage.selectedTargetId, approvals: f.selectedPort,
      openBindings: () => ({ database: db, bucket: f.bucket, cryptoEnv: { TAKOSUMI_DEV_MODE: "1" }, storageProfile: { kind: "oss-r2" } }) });
    await expect(missingKey.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).rejects.toThrow();
    expect(dbReads).toBe(0);
    expect(f.bucket.puts).toBe(0);
    const bindings: ReturnType<Parameters<typeof createPrivateR2StateRecoveryOperator>[0]["openBindings"]> = {
      database: db, bucket: f.bucket, cryptoEnv: { TAKOSUMI_SECRET_STORE_PASSPHRASE: KEY }, storageProfile: { kind: "oss-r2" },
    };
    Reflect.deleteProperty(bindings, "storageProfile");
    const missingProfile = createPrivateR2StateRecoveryOperator({ selectedTargetId: f.stage.selectedTargetId,
      approvals: f.selectedPort, openBindings: () => bindings });
    await expect(missingProfile.stageRecoveryState({ approvalRef: "stage-proof", plaintext: STATE })).rejects.toThrow();
    expect(dbReads).toBe(0);
    expect(f.bucket.puts).toBe(0);
  });
});

test("signed holder approval drives the existing private stage and separate commit while revocation blocks exact replay admission", async () => {
  await use(async f => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const identity = { issuer: "test-private-recovery-issuer", keyId: "test-p256", selectedTargetId: f.stage.selectedTargetId };
    const issuer = createSignedStateRecoveryApprovalIssuer({ ...identity, signingKey: keys.privateKey });
    const rows = new Map<string, unknown>();
    const lookups: string[][] = [];
    const currentLookup: CurrentSignedStateRecoveryApprovalLookup = {
      async readCurrentSignedStateRecoveryApproval(input) {
        lookups.push(Object.keys(input));
        return rows.get(input.holderProofDigest);
      },
    };
    const approvals = createSignedStateRecoveryApprovalReader({ ...identity, publicKey: keys.publicKey, currentLookup });
    let opens = 0;
    const operator = createPrivateStateRecoveryOperator({ selectedTargetId: f.stage.selectedTargetId, approvals,
      openResources: async () => { opens++; return { store: f.store, artifacts: f.artifacts }; } });
    const stage = await issuer.issueStageApproval(f.stage);
    rows.set(stage.holderProofDigest, { status: "active", record: stage.record }); // Explicit test publication.
    const receipt = await operator.stageRecoveryState({ approvalRef: stage.approvalRef, plaintext: STATE });
    expect(receipt.plaintextSha256).toBe(f.stage.plaintextSha256);
    expect(f.bucket.puts).toBe(1);
    const commitRecord = f.issueCommit(receipt); // Human-intent fixture action, never automatic issuance.
    const commit = await issuer.issueCommitApproval(commitRecord);
    rows.set(commit.holderProofDigest, { status: "active", record: commit.record });
    expect((await operator.commitRecoveryState({ approvalRef: commit.approvalRef })).status).toBe("committed");
    expect((await operator.commitRecoveryState({ approvalRef: commit.approvalRef })).status).toBe("replayed");
    const before = opens;
    rows.set(commit.holderProofDigest, { status: "revoked" });
    await expect(operator.commitRecoveryState({ approvalRef: commit.approvalRef })).rejects.toThrow();
    expect(opens).toBe(before);
    expect(lookups.every(keys => keys.join(",") === "holderProofDigest")).toBeTrue();
    expect(f.bucket.puts).toBe(1);
    expect(f.bucket.deletes).toBe(0);
    expect((await f.store.getCapsule(f.stage.capsuleId))?.currentStateGeneration).toBe(1);
  });
});
