import { unzipSync, zipSync } from "fflate";
import { sha256Digest, stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { checkApplyExpected } from "../../core/domains/deploy-control/validation.ts";
import { readCurrentStatePlanProvenance } from "../../core/domains/deploy-control/run-engine/applied_state_provenance.ts";
import { recoveryPlanMatchesSource } from "../../core/domains/deploy-control/recovery_plan_provenance.ts";
import { readBoundedR2ObjectBytes } from "./runner_artifact_reads.ts";
import { sealedStateArtifactBytes, type StateArtifactCrypto } from "./state_crypto.ts";
import type { R2Bucket } from "./bindings.ts";

const digest = /^sha256:[0-9a-f]{64}$/u;
const component = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,159}$/u;
const limit = 8 * 1024 * 1024;
function refuse(): never { throw new Error("transfer_configuration_unavailable"); }
function safe(segment: string) {
  return component.test(segment) && !segment.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(segment);
}

/** Reopen only the exact applied Plan, including a restore's original producer.
 * The private Plan inputs may have been retired long before this request. */
export async function transferConfiguration(store: OpenTofuControlStore, capsuleId: string, bucket: string) {
  const capsule = await store.getCapsule(capsuleId);
  if (capsule?.id !== capsuleId || !component.test(bucket)) refuse();
  const provenance = await readCurrentStatePlanProvenance(store, capsule);
  if (!provenance) refuse();
  const { plan, producer } = provenance;
  if (!plan?.sourceSnapshotId || !component.test(plan.id) || plan.source.kind !== "git" || plan.operation === "destroy") refuse();
  const recovery = await store.getStateRecoveryRun(producer.createdByRunId);
  const writerId = recovery?.stateRecovery?.failedApplyRunId ?? producer.createdByRunId;
  const writer = await store.getApplyRun(writerId);
  if (writer?.id !== writerId || writer.workspaceId !== capsule.workspaceId || writer.capsuleId !== capsuleId ||
    writer.planRunId !== plan.id || writer.operation !== plan.operation ||
    (recovery ? writer.status !== "failed" : writer.status !== "succeeded" || writer.stateVersionId !== producer.id)) refuse();
  await checkApplyExpected(writer.expected, plan);
  const snapshot = await store.getSourceSnapshot(plan.sourceSnapshotId);
  const root = await store.getCapsuleStorageRoot(capsuleId);
  if (!root || !snapshot || snapshot.id !== plan.sourceSnapshotId || !recoveryPlanMatchesSource(capsule, plan, snapshot) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(snapshot.resolvedCommit) || !digest.test(snapshot.archiveDigest) ||
    await stableJsonDigest(plan.source) !== plan.sourceDigest) refuse();
  const prefix = root + "/runs/" + plan.id + "/";
  const binary = plan.planArtifact;
  const lock = plan.providerLockArtifact;
  if (binary?.kind !== "object-storage" || binary.ref !== "r2://" + bucket + "/" + prefix + "plan.bin" ||
    binary.digest !== plan.planDigest || !digest.test(binary.digest) || !Number.isSafeInteger(binary.sizeBytes) ||
    !binary.sizeBytes || binary.sizeBytes < 1 || binary.sizeBytes > 24 * 1024 * 1024 || lock === undefined) refuse();
  if (lock === null) {
    if (plan.providerLockDigest !== undefined || plan.requiredProviders.length || plan.requiredProviderRequirements?.length) refuse();
  } else if (lock.kind !== "object-storage" || lock.ref !== "r2://" + bucket + "/" + prefix + "provider-lockfile.hcl" ||
    lock.digest !== plan.providerLockDigest || !digest.test(lock.digest) || !Number.isSafeInteger(lock.sizeBytes) ||
    !lock.sizeBytes || lock.sizeBytes < 1 || lock.sizeBytes > 1024 * 1024) refuse();
  const source = { commit: snapshot.resolvedCommit, sourcePath: snapshot.path, modulePath: plan.source.modulePath ?? ".",
    archiveDigest: snapshot.archiveDigest, sourceSnapshotId: snapshot.id };
  const descriptor = { source, prefix, planId: plan.id, writerId, binary, lock };
  return { ...descriptor, digest: await stableJsonDigest(descriptor) };
}

type Configuration = Awaited<ReturnType<typeof transferConfiguration>>;

export async function readTransferBundle(config: Configuration, artifacts: Pick<R2Bucket, "get">,
  crypto: StateArtifactCrypto, state: Uint8Array) {
  async function read(lock: boolean) {
    const descriptor = lock ? config.lock : config.binary;
    if (!descriptor?.sizeBytes) refuse();
    const key = config.prefix + (lock ? "provider-lockfile.hcl.enc" : "plan.bin.enc");
    const object = await artifacts.get(key);
    const meta = object?.customMetadata;
    if (!object || object.key !== key || object.httpMetadata?.contentType !== "application/octet-stream" ||
      meta?.["takosumi-plan-run-id"] !== config.planId || meta["takosumi-content-digest"] !== descriptor.digest ||
      meta["takosumi-encryption-format"] !== "aes-gcm-bytes-v2" ||
      meta["takosumi-ciphertext-length"] !== String(object.size) || object.size !== sealedStateArtifactBytes(descriptor.sizeBytes) ||
      (lock && (meta["takosumi-provider-lockfile"] !== "true" ||
        meta["takosumi-size-bytes"] !== String(descriptor.sizeBytes)))) refuse();
    const bytes = await crypto.open(await readBoundedR2ObjectBytes(object, lock ? "provider_lockfile" : "plan", object.size),
      descriptor.digest);
    if (bytes.length !== descriptor.sizeBytes || await sha256Digest(bytes) !== descriptor.digest) refuse();
    return bytes;
  }
  const lock = config.lock ? await read(true) : null;
  const binary = await read(false);
  try {
    return packageConfiguration(binary, lock, state, config.source);
  } finally { binary.fill(0); lock?.fill(0); }
}

/** Select only OpenTofu module configuration. Never include the binary plan,
 * prior state, tfvars, CLI configuration, provider binaries or arbitrary paths. */
export function packageConfiguration(binary: Uint8Array, lock: Uint8Array | null,
  state: Uint8Array, source: Configuration["source"]) {
  const files: Record<string, Uint8Array> = Object.create(null);
  const selected = new Map<string, number>();
  let count = 0, total = 0;
  const config = unzipSync(binary, { filter(info) {
    if (++count > 4096) refuse();
    if (!info.name.startsWith("tfconfig/") && info.name !== ".terraform.lock.hcl") return false;
    total += info.originalSize;
    if (selected.has(info.name) || total > limit || !Number.isSafeInteger(info.originalSize) ||
      info.originalSize < 0 || info.size > limit || (info.compression === 0 && info.originalSize !== info.size)) refuse();
    selected.set(info.name, info.originalSize);
    return true;
  } });
  for (const [name, size] of selected) if (config[name]?.byteLength !== size) refuse();
  const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const embedded = config[".terraform.lock.hcl"];
  if (!embedded) refuse();
  if (lock) {
    if (lock.length !== embedded.length || !lock.every((byte, i) => byte === embedded[i])) refuse();
    files[".terraform.lock.hcl"] = lock;
  } else if (decode(embedded).split("\n").some(line => line.trim() && !line.trim().startsWith("#"))) refuse();
  const modules: unknown = JSON.parse(decode(config["tfconfig/modules.json"]!));
  if (!Array.isArray(modules) || !modules.length) refuse();
  const dirs = new Map<string, string>();
  const paths = new Set<string>();
  for (const m of modules) {
    if (!m || typeof m.Key !== "string" || typeof m.Dir !== "string" || dirs.has(m.Key) ||
      paths.has(m.Dir.toLowerCase())) refuse();
    if (m.Key === "") {
      if (m.Dir !== "." || m.Source !== undefined) refuse();
    } else if (!m.Key.split(".").every(safe) || !m.Dir.split("/").every(safe) ||
      typeof m.Source !== "string" || !m.Source.startsWith("./") || !m.Source.slice(2).split("/").every(safe)) refuse();
    dirs.set(m.Key, m.Dir);
    paths.add(m.Dir.toLowerCase());
  }
  if (!dirs.has("")) refuse();
  for (const m of modules) {
    if (!m.Key) continue;
    const parent = dirs.get(m.Key.split(".").slice(0, -1).join("."));
    if (!parent || m.Dir !== (parent === "." ? "" : parent + "/") + m.Source.slice(2)) refuse();
  }
  const populated = new Set<string>();
  for (const [name, bytes] of Object.entries(config)) {
    if (name === "tfconfig/modules.json" || name === ".terraform.lock.hcl") continue;
    const match = /^tfconfig\/m-([^/]*)\/([^/]+)$/u.exec(name);
    if (!match || !safe(match[2]!) || !/\.(?:tf|tofu)(?:\.json)?$/u.test(match[2]!)) refuse();
    const dir = dirs.get(match[1]!);
    if (!dir) refuse();
    const path = (dir === "." ? "" : dir + "/") + match[2];
    if (path.length > 512 || paths.has(path.toLowerCase())) refuse();
    paths.add(path.toLowerCase());
    populated.add(dir);
    files[path] = bytes;
  }
  if (populated.size !== dirs.size) refuse();
  files["terraform.tfstate"] = state;
  files["takosumi-source.json"] = new TextEncoder().encode(JSON.stringify({
    format: "takosumi.opentofu-transfer/v1", ...source,
    instructions: "Verify sources and dependencies. Supply credentials and missing files separately. Keep the source frozen.",
  }, null, 2) + "\n");
  return zipSync(files, { level: 0 });
}
