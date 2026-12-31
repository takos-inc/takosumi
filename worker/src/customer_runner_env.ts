import { refuseConnectionLaunch } from "../../core/domains/deploy-control/connection_launch.ts";
import type {
  ConnectionRunnerInvocation,
  ConnectionRunnerTarget,
} from "../../core/domains/deploy-control/connection_runner.ts";
import {
  createDefaultRunnerProfiles,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
} from "../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import {
  normalizeTakoformHostOrigin,
  qualifyTakoformContainerConnection,
  validatePinnedOciImageRef,
  validateTakoformContainerConnection,
  validateTakoformRegistryAuthJson,
  type TakoformContainerFetch,
} from "../../providers/takoform/container-launch.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import type { OwnerRunnerRegistration } from "./customer_runner_registration.ts";
import { remoteRunnerDelegatedApproval } from "./remote_runner_approval.ts";
import type { D1LaunchControl } from "./d1_connection_runner.ts";
import type { CustomerRunnerOwnerOptions } from "./customer_runner_owner.ts";
import type { D1CustomerRunnerHostOption } from "./d1_customer_runner_registrations.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import { validateCloudflareContainerConnection, validateCloudflarePrivateContainerHostConnection } from "../../providers/cloudflare/container-launch.ts";
import {
  normalizeTakoformEgressConfig,
  type TakoformContainerCpu,
  type TakoformContainerEgress,
} from "./takoform_container_driver.ts";

const MAX_CONFIG_BYTES = 32_768;
const MAX_ENTRIES = 16;
const PROFILE_ID_PATTERN = /^oci-[a-f0-9]{64}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const EXECUTOR_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const LABEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,63}$/;
/** Dedicated prefix allowlist: prevents customer traffic from ever reaching internal platform bindings. */
const SERVICE_BINDING_NAME_PATTERN = /^CUSTOMER_RUNNER_[A-Z0-9_]{1,48}$/;
/** Dedicated secret prefix allowlist: prevents customer runners from reading unrelated Worker secrets. */
const SECRET_BINDING_NAME_PATTERN = /^CUSTOMER_RUNNER_TOKEN_[A-Z0-9_]{1,48}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const TOKEN_CONTROL_CHAR_PATTERN = /[\u0000-\u0020\u007f]/u;
const ALLOWED_CPU_VALUES = new Set<number>([0.25, 0.5, 1, 2, 4]);
const MAX_SECRET_BYTES = 32_768;
const CUSTOMER_RUNNER_HOST_ORIGIN = "https://customer-runner.internal";

const ALLOWED_REMOTE_ENTRY_KEYS = new Set([
  "kind",
  "profileId",
  "connectionId",
  "ownerAccountId",
  "workspaceId",
  "executorId",
  "imageDigest",
  "remoteOrigin",
  "serviceBindingName",
  "label",
  "standardExecutorId",
  "standardImageDigest",
  "profileName",
  "expiresAt",
  "approvalMode",
]);

const ALLOWED_TAKOFORM_ENTRY_KEYS = new Set([
  "kind",
  "profileId",
  "connectionId",
  "ownerAccountId",
  "workspaceId",
  "executorId",
  "imageRef",
  "imageDigest",
  "hostOrigin",
  "relayOrigin",
  "tokenSecretName",
  "relayTokenSecretName",
  "registryAuthSecretName",
  "serviceBindingName",
  "port",
  "cpu",
  "memoryMb",
  "diskMb",
  "shutdownGraceSeconds",
  "egress",
  "egressAllowlist",
  "label",
  "standardExecutorId",
  "standardImageDigest",
  "profileName",
  "expiresAt",
]);

const ALLOWED_CLOUDFLARE_ENTRY_KEYS = new Set([
  "kind", "profileId", "connectionId", "ownerAccountId", "workspaceId",
  "executorId", "imageDigest", "accountId", "imageName", "instance",
  "serviceBindingName", "label", "standardExecutorId", "standardImageDigest",
  "profileName", "expiresAt", "launchAuthority", "registrationScope",
]);
const CLOUDFLARE_ACCOUNT_ID = /^[a-f0-9]{32}$/u;
const CLOUDFLARE_IMAGE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;
const CLOUDFLARE_INSTANCES = new Set(["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"]);

export interface CustomerRemoteRunnerEnvPin {
  readonly kind?: "remote";
  readonly profileId: string;
  readonly connectionId: string;
  readonly ownerAccountId: string;
  readonly workspaceId: string;
  readonly executorId: string;
  readonly imageDigest: string;
  readonly remoteOrigin: string;
  readonly serviceBindingName: string;
  readonly label?: string;
  readonly standardExecutorId?: string;
  readonly standardImageDigest?: string;
  readonly profileName?: string;
  readonly expiresAt?: number;
  /** Host owner explicitly delegates exact per-Run consent import. */
  readonly approvalMode?: "owner-cli" | "control-consent";
}

export interface CustomerTakoformRunnerEnvPin {
  readonly kind: "takoform";
  readonly profileId: string;
  readonly connectionId: string;
  readonly ownerAccountId: string;
  readonly workspaceId: string;
  readonly executorId: string;
  readonly imageRef: string;
  readonly imageDigest: string;
  readonly hostOrigin: string;
  readonly relayOrigin?: string;
  readonly tokenSecretName: string;
  readonly relayTokenSecretName?: string;
  readonly registryAuthSecretName?: string;
  readonly serviceBindingName?: string;
  readonly port?: number;
  readonly cpu?: TakoformContainerCpu;
  readonly memoryMb?: number;
  readonly diskMb?: number;
  readonly shutdownGraceSeconds?: number;
  readonly egress?: TakoformContainerEgress;
  readonly egressAllowlist?: readonly string[];
  readonly label?: string;
  readonly standardExecutorId?: string;
  readonly standardImageDigest?: string;
  readonly profileName?: string;
  readonly expiresAt?: number;
}

export interface CustomerCloudflareRunnerEnvPin {
  readonly kind: "cloudflare";
  readonly profileId: string;
  readonly connectionId: string;
  readonly ownerAccountId: string;
  readonly workspaceId: string;
  readonly executorId: string;
  readonly imageDigest: string;
  readonly accountId: string;
  readonly imageName: string;
  readonly instance: "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
  readonly serviceBindingName: string;
  /** Explicit preapproved personal registration; absent pins remain Workspace-only. */
  readonly registrationScope?: "account";
  /** Independent private Container host; never a Provider credential capability. */
  readonly launchAuthority?: "private-container-host-v1";
  readonly label?: string;
  readonly standardExecutorId?: string;
  readonly standardImageDigest?: string;
  readonly profileName?: string;
  readonly expiresAt?: number;
}

export type CustomerRunnerEnvPin = CustomerRemoteRunnerEnvPin | CustomerTakoformRunnerEnvPin | CustomerCloudflareRunnerEnvPin;

type Snapshot = Readonly<{
  raw: unknown;
  controlDb: unknown;
  hostComposition: unknown;
  environment: unknown;
  bindings: ReadonlyArray<readonly [string, unknown]>;
  registrations: readonly OwnerRunnerRegistration[];
}>;

const EMPTY_REGISTRATIONS: readonly OwnerRunnerRegistration[] = Object.freeze([]);
const snapshots = new WeakMap<object, Snapshot>();

function invalid(detail: string): never {
  throw new TypeError(`Invalid TAKOSUMI_CUSTOMER_RUNNERS configuration: ${detail}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireMatchedString(
  record: Record<string, unknown>,
  key: string,
  pattern: RegExp,
): string {
  const value = record[key];
  if (typeof value !== "string" || value !== value.trim() || !pattern.test(value)) {
    invalid(`${key} is missing or malformed`);
  }
  return value;
}

function optionalBoundedInteger(
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function resolveRunnerFetcherBinding(
  env: CloudflareWorkerEnv,
  serviceBindingName: string,
  pinnedBindings: [string, unknown][],
): { fetch(request: Request): Promise<Response> } {
  if (!SERVICE_BINDING_NAME_PATTERN.test(serviceBindingName)) {
    invalid(`serviceBindingName ${serviceBindingName} must use the CUSTOMER_RUNNER_ prefix`);
  }
  if (!Object.prototype.hasOwnProperty.call(env, serviceBindingName)) {
    invalid(`service binding ${serviceBindingName} is missing from Worker env`);
  }
  const binding = Reflect.get(env as Record<string, unknown>, serviceBindingName);
  if (typeof binding !== "object" || binding === null) {
    invalid(`service binding ${serviceBindingName} must be a Fetcher or VPC Service binding`);
  }
  const fetchFn = (binding as { fetch?: unknown }).fetch;
  if (typeof fetchFn !== "function") {
    invalid(`service binding ${serviceBindingName} does not expose fetch()`);
  }
  pinnedBindings.push([serviceBindingName, binding]);
  // Works uniformly for Cloudflare mTLS Fetcher bindings, Workers VPC Service
  // bindings, and Service Bindings without detaching `this` or triggering Proxy `.bind`.
  return Object.freeze({
    fetch(request: Request): Promise<Response> {
      return Promise.resolve(
        Reflect.apply(fetchFn as (req: Request) => Promise<Response>, binding, [request]),
      );
    },
  });
}

function resolveRunnerSecretBinding(
  env: CloudflareWorkerEnv,
  secretBindingName: string,
  label: string,
  pinnedBindings: [string, unknown][],
  mode: "bearer" | "registry-json",
): string {
  if (!SECRET_BINDING_NAME_PATTERN.test(secretBindingName)) {
    invalid(`${label} must use the CUSTOMER_RUNNER_TOKEN_ prefix`);
  }
  if (!Object.prototype.hasOwnProperty.call(env, secretBindingName)) {
    invalid(`secret binding ${secretBindingName} is missing from Worker env`);
  }
  const value = Reflect.get(env as Record<string, unknown>, secretBindingName);
  if (typeof value !== "string") {
    invalid(`secret binding ${secretBindingName} must be a non-empty string`);
  }
  if (mode === "bearer") {
    if (
      value.length < 16 ||
      value.length > 4096 ||
      TOKEN_CONTROL_CHAR_PATTERN.test(value)
    ) {
      invalid(`secret binding ${secretBindingName} is not a valid bearer token`);
    }
  } else {
    if (
      new TextEncoder().encode(value).byteLength > MAX_SECRET_BYTES ||
      !validateTakoformRegistryAuthJson(value)
    ) {
      invalid(`secret binding ${secretBindingName} is not valid registry auth JSON`);
    }
  }
  pinnedBindings.push([secretBindingName, value]);
  return value;
}

function parseCommonFields(
  rawEntry: Record<string, unknown>,
  defaultLabel: string,
  seenProfiles: Set<string>,
  seenExecutors: Set<string>,
) {
  const profileId = requireMatchedString(rawEntry, "profileId", PROFILE_ID_PATTERN);
  const connectionId = requireMatchedString(rawEntry, "connectionId", IDENTIFIER_PATTERN);
  const ownerAccountId = requireMatchedString(rawEntry, "ownerAccountId", IDENTIFIER_PATTERN);
  const workspaceId = requireMatchedString(rawEntry, "workspaceId", IDENTIFIER_PATTERN);
  const executorId = requireMatchedString(rawEntry, "executorId", EXECUTOR_ID_PATTERN);
  const imageDigest = requireMatchedString(rawEntry, "imageDigest", DIGEST_PATTERN);

  if (executorId === DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID) {
    invalid("executorId cannot reuse the default runner executor");
  }
  if (seenProfiles.has(profileId)) invalid(`duplicate profileId ${profileId}`);
  if (seenExecutors.has(executorId)) invalid(`duplicate executorId ${executorId}`);
  seenProfiles.add(profileId);
  seenExecutors.add(executorId);

  const label = rawEntry.label === undefined
    ? defaultLabel
    : requireMatchedString(rawEntry, "label", LABEL_PATTERN);
  const standardExecutorId = rawEntry.standardExecutorId === undefined
    ? executorId
    : requireMatchedString(rawEntry, "standardExecutorId", EXECUTOR_ID_PATTERN);
  const standardImageDigest = rawEntry.standardImageDigest === undefined
    ? imageDigest
    : requireMatchedString(rawEntry, "standardImageDigest", DIGEST_PATTERN);
  if (
    standardExecutorId === DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
    (executorId === standardExecutorId) !== (imageDigest === standardImageDigest)
  ) {
    invalid("standardExecutorId and standardImageDigest must match executorId/imageDigest parity");
  }

  let profileName: string | undefined;
  if (rawEntry.profileName !== undefined) {
    if (
      typeof rawEntry.profileName !== "string" ||
      rawEntry.profileName.length === 0 ||
      rawEntry.profileName.length > 80 ||
      rawEntry.profileName !== rawEntry.profileName.trim() ||
      CONTROL_CHAR_PATTERN.test(rawEntry.profileName)
    ) {
      invalid("profileName is malformed");
    }
    profileName = rawEntry.profileName;
  }

  let expiresAt: number | undefined;
  if (rawEntry.expiresAt !== undefined) {
    if (
      typeof rawEntry.expiresAt !== "number" ||
      !Number.isSafeInteger(rawEntry.expiresAt) ||
      rawEntry.expiresAt <= 0
    ) {
      invalid("expiresAt must be a positive safe integer epoch timestamp");
    }
    expiresAt = rawEntry.expiresAt;
  }

  return {
    profileId,
    connectionId,
    ownerAccountId,
    workspaceId,
    executorId,
    imageDigest,
    label,
    standardExecutorId,
    standardImageDigest,
    profileName,
    expiresAt,
  };
}

function buildWorkspaceAuthorizer(
  env: Pick<CloudflareWorkerEnv, "TAKOSUMI_CONTROL_DB">,
  ownerAccountId: string,
  workspaceId: string,
): (accountId: string, candidateWorkspaceId: string) => Promise<boolean> {
  const controlDb = env.TAKOSUMI_CONTROL_DB;
  return async (accountId: string, candidateWorkspaceId: string): Promise<boolean> => {
    if (accountId !== ownerAccountId || candidateWorkspaceId !== workspaceId) {
      return false;
    }
    if (!controlDb) return false;
    try {
      // Read from the primary D1 session so freshly suspended, downgraded, or
      // archived memberships are never satisfied from a stale read replica.
      const store = createCloudflareD1OpenTofuControlStore(storedOwnerDatabase(controlDb), {
        schemaMode: "predeployed",
      });
      if (typeof store.readWorkspaceMembership !== "function") return false;
      const membership = await store.readWorkspaceMembership(workspaceId, accountId);
      if (
        !membership ||
        membership.workspace.id !== workspaceId ||
        membership.workspace.archivedAt !== undefined ||
        membership.member.workspaceId !== workspaceId ||
        membership.member.accountId !== accountId ||
        membership.member.status !== "active"
      ) {
        return false;
      }
      return membership.member.roles.some(
        (role) => role === "owner" || role === "admin" || role === "member",
      );
    } catch {
      return false;
    }
  };
}

function cloudflareImagePolicy(
  env: Pick<CloudflareWorkerEnv, "TAKOSUMI_CONTROL_DB">,
  common: ReturnType<typeof parseCommonFields>, accountId: string,
  launchAuthority?: CustomerCloudflareRunnerEnvPin["launchAuthority"],
) {
  const basePolicy = buildImagePolicy(common);
  return Object.freeze({ ...basePolicy,
    async verify(candidate: ConnectionRunnerTarget) {
      const baseline = await basePolicy.verify(candidate);
      const db = env.TAKOSUMI_CONTROL_DB;
      if (!baseline.trusted || !db) return { imageDigest: candidate.imageDigest,
        trusted: false, compatible: false };
      try {
        const store = createCloudflareD1OpenTofuControlStore(storedOwnerDatabase(db),
          { schemaMode: "predeployed" });
        const connection = await store.getConnection(common.connectionId);
        const ok = connection?.ownerAccountId === common.ownerAccountId &&
          (launchAuthority === "private-container-host-v1"
            ? validateCloudflarePrivateContainerHostConnection(connection, accountId)
            : validateCloudflareContainerConnection(connection, accountId)).ok;
        return { imageDigest: candidate.imageDigest, trusted: ok, compatible: ok };
      } catch { return { imageDigest: candidate.imageDigest, trusted: false, compatible: false }; }
    },
  });
}

function cloudflareLaunchAuthority(raw: Record<string, unknown>): CustomerCloudflareRunnerEnvPin["launchAuthority"] {
  if (raw.launchAuthority === undefined) return undefined;
  if (raw.launchAuthority !== "private-container-host-v1") invalid("unknown Cloudflare launchAuthority");
  return raw.launchAuthority;
}

function buildImagePolicy(params: {
  readonly connectionId: string;
  readonly ownerAccountId: string;
  readonly workspaceId: string;
  readonly executorId: string;
  readonly imageDigest: string;
  readonly standardExecutorId: string;
  readonly standardImageDigest: string;
  readonly label: string;
  readonly expiresAt?: number;
}) {
  return Object.freeze({
    standardExecutorId: params.standardExecutorId,
    standardImageDigest: params.standardImageDigest,
    label: params.label,
    async verify(candidate: ConnectionRunnerTarget) {
      const ok =
        candidate.computeProvider === undefined &&
        candidate.connectionId === params.connectionId &&
        candidate.ownerAccountId === params.ownerAccountId &&
        candidate.workspaceId === params.workspaceId &&
        candidate.executorId === params.executorId &&
        candidate.imageDigest === params.imageDigest &&
        (params.expiresAt === undefined || params.expiresAt > Date.now());
      return {
        imageDigest: candidate.imageDigest,
        trusted: ok,
        compatible: ok,
      };
    },
  });
}

async function derivePerRunRelayToken(
  profileId: string,
  runId: string,
  leaseToken: string,
): Promise<string> {
  const digest = await stableJsonDigest({
    kind: "takosumi.takoform.relay-token.v1",
    profileId,
    runId,
    leaseToken,
  });
  return `rtk_${digest.slice(7)}`;
}

function parseRemoteEntry(
  rawEntry: Record<string, unknown>,
  env: CloudflareWorkerEnv,
  seenProfiles: Set<string>,
  seenExecutors: Set<string>,
  pinnedBindings: [string, unknown][],
): OwnerRunnerRegistration {
  for (const key of Object.keys(rawEntry)) {
    if (!ALLOWED_REMOTE_ENTRY_KEYS.has(key)) invalid(`unknown key ${key}`);
  }
  const common = parseCommonFields(rawEntry, "Docker", seenProfiles, seenExecutors);
  const remoteOrigin = rawEntry.remoteOrigin;
  if (typeof remoteOrigin !== "string" || remoteOrigin !== remoteOrigin.trim()) {
    invalid("remoteOrigin is missing or malformed");
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(remoteOrigin);
  } catch {
    invalid("remoteOrigin is not a valid URL");
  }
  if (
    parsedOrigin.protocol !== "https:" ||
    parsedOrigin.origin !== remoteOrigin ||
    parsedOrigin.username ||
    parsedOrigin.password
  ) {
    invalid("remoteOrigin must be an exact https:// origin");
  }
  const serviceBindingName = requireMatchedString(
    rawEntry,
    "serviceBindingName",
    SERVICE_BINDING_NAME_PATTERN,
  );

  const client = resolveRunnerFetcherBinding(env, serviceBindingName, pinnedBindings);
  const target = Object.freeze({
    connectionId: common.connectionId,
    ownerAccountId: common.ownerAccountId,
    workspaceId: common.workspaceId,
    executorId: common.executorId,
    imageDigest: common.imageDigest,
  });

  const { executionEvidenceAuthority: _ignored, ...baseProfile } = createDefaultRunnerProfiles(1)[0]!;
  const profile = Object.freeze({
    ...baseProfile,
    name: common.profileName ?? `Customer Runner (${common.label})`,
    substrate: "oci-remote",
    description: "Isolated single-run OCI task executed on an enrolled customer Runner host.",
  });
  const mode = rawEntry.approvalMode ?? "owner-cli";
  if (mode !== "owner-cli" && mode !== "control-consent") invalid("unsupported remote approvalMode");
  const imagePolicy = buildImagePolicy(common);
  const canRunInWorkspace = buildWorkspaceAuthorizer(env, common.ownerAccountId, common.workspaceId);
  const remote = Object.freeze({ origin: remoteOrigin, client });
  const controlDb = env.TAKOSUMI_CONTROL_DB;
  if (mode === "control-consent" && !controlDb) invalid("control-consent requires the Control D1 binding");
  const authorize = mode === "control-consent" && controlDb
    ? remoteRunnerDelegatedApproval(remote,
      { db: storedOwnerDatabase(controlDb), target, profileId: common.profileId, canRunInWorkspace },
      { hostOptionId: common.profileId, destinationLabel: common.label, target,
        profileId: common.profileId, imagePolicy, canRunInWorkspace })
    : "task-owner" as const;

  return Object.freeze({
    approved: Object.freeze({ profileId: common.profileId, target }),
    profile,
    remote, imagePolicy, canRunInWorkspace, authorize,
  });
}

function parseCloudflareEntry(
  rawEntry: Record<string, unknown>, env: CloudflareWorkerEnv,
  seenProfiles: Set<string>, seenExecutors: Set<string>,
  pinnedBindings: [string, unknown][],
): OwnerRunnerRegistration {
  for (const key of Object.keys(rawEntry)) {
    if (!ALLOWED_CLOUDFLARE_ENTRY_KEYS.has(key)) invalid(`unknown key ${key}`);
  }
  const common = parseCommonFields(rawEntry, "Cloudflare Containers", seenProfiles, seenExecutors);
  if (rawEntry.registrationScope !== undefined && rawEntry.registrationScope !== "account")
    invalid("unsupported Cloudflare Runner registration scope");
  const accountId = requireMatchedString(rawEntry, "accountId", CLOUDFLARE_ACCOUNT_ID);
  const imageName = requireMatchedString(rawEntry, "imageName", CLOUDFLARE_IMAGE_NAME);
  const instance = requireMatchedString(rawEntry, "instance", /^[a-z0-9-]+$/u);
  if (!CLOUDFLARE_INSTANCES.has(instance)) invalid("unsupported Cloudflare Container instance");
  const launchAuthority = cloudflareLaunchAuthority(rawEntry);
  const serviceBindingName = requireMatchedString(rawEntry, "serviceBindingName", SERVICE_BINDING_NAME_PATTERN);
  if (serviceBindingName === "CUSTOMER_RUNNER_OWNER") invalid("Cloudflare host binding cannot be the owner authority");
  const client = resolveRunnerFetcherBinding(env, serviceBindingName, pinnedBindings);
  const target = Object.freeze({ connectionId: common.connectionId,
    ownerAccountId: common.ownerAccountId, workspaceId: common.workspaceId,
    executorId: common.executorId, imageDigest: common.imageDigest });
  const imagePolicy = cloudflareImagePolicy(env, common, accountId, launchAuthority);
  const { executionEvidenceAuthority: _ignored, ...baseProfile } = createDefaultRunnerProfiles(1)[0]!;
  const profile = Object.freeze({ ...baseProfile,
    name: common.profileName ?? `Customer Runner (${common.label})`, substrate: "oci-remote",
    description: "Isolated single-run OCI task on an enrolled customer Cloudflare Container host.",
  });
  return Object.freeze({ approved: Object.freeze({ profileId: common.profileId, target }),
    ...(rawEntry.registrationScope === "account" ? { registrationScope: "account" as const } : {}),
    profile, remote: Object.freeze({ origin: CUSTOMER_RUNNER_HOST_ORIGIN, client,
      ...(launchAuthority ? { launchAuthority, accountId, imageName } : {}) }),
    cloudflare: Object.freeze({ accountId, imageName,
      instance: instance as CustomerCloudflareRunnerEnvPin["instance"],
      ...(launchAuthority ? { launchAuthority } : {}) }),
    imagePolicy, canRunInWorkspace: buildWorkspaceAuthorizer(env, common.ownerAccountId, common.workspaceId),
    authorize: "cloudflare-owner" as const,
  });
}

function parseTakoformEntry(
  rawEntry: Record<string, unknown>,
  env: CloudflareWorkerEnv,
  seenProfiles: Set<string>,
  seenExecutors: Set<string>,
  pinnedBindings: [string, unknown][],
): OwnerRunnerRegistration {
  for (const key of Object.keys(rawEntry)) {
    if (!ALLOWED_TAKOFORM_ENTRY_KEYS.has(key)) invalid(`unknown key ${key}`);
  }
  const common = parseCommonFields(rawEntry, "Takoform", seenProfiles, seenExecutors);
  const allowWorkersDev = env.TAKOSUMI_ENVIRONMENT === "staging";

  let hostOrigin: string;
  try {
    hostOrigin = normalizeTakoformHostOrigin(rawEntry.hostOrigin as string, { allowWorkersDev });
  } catch (error) {
    invalid(error instanceof Error ? error.message : "hostOrigin is invalid");
  }

  let relayOrigin = hostOrigin;
  if (rawEntry.relayOrigin !== undefined) {
    try {
      relayOrigin = normalizeTakoformHostOrigin(rawEntry.relayOrigin as string, { allowWorkersDev });
    } catch (error) {
      invalid(error instanceof Error ? error.message : "relayOrigin is invalid");
    }
  }

  let pinnedImageRef: string;
  try {
    pinnedImageRef = validatePinnedOciImageRef(rawEntry.imageRef as string, common.imageDigest).imageRef;
  } catch (error) {
    invalid(error instanceof Error ? error.message : "imageRef is invalid");
  }

  const tokenSecretName = requireMatchedString(
    rawEntry,
    "tokenSecretName",
    SECRET_BINDING_NAME_PATTERN,
  );
  const hostToken = resolveRunnerSecretBinding(
    env,
    tokenSecretName,
    "tokenSecretName",
    pinnedBindings,
    "bearer",
  );

  let configuredRelayToken: string | undefined;
  let relayTokenSecretName: string | undefined;
  if (rawEntry.relayTokenSecretName !== undefined) {
    relayTokenSecretName = requireMatchedString(
      rawEntry,
      "relayTokenSecretName",
      SECRET_BINDING_NAME_PATTERN,
    );
    if (relayTokenSecretName === tokenSecretName) {
      invalid("relayTokenSecretName must be distinct from tokenSecretName");
    }
    configuredRelayToken = resolveRunnerSecretBinding(
      env,
      relayTokenSecretName,
      "relayTokenSecretName",
      pinnedBindings,
      "bearer",
    );
    if (
      configuredRelayToken.includes(hostToken) ||
      hostToken.includes(configuredRelayToken)
    ) {
      invalid("relayTokenSecretName value must be distinct from Host token");
    }
  }

  let registryAuthJson: string | undefined;
  let registryAuthSecretName: string | undefined;
  if (rawEntry.registryAuthSecretName !== undefined) {
    registryAuthSecretName = requireMatchedString(
      rawEntry,
      "registryAuthSecretName",
      SECRET_BINDING_NAME_PATTERN,
    );
    if (
      registryAuthSecretName === tokenSecretName ||
      registryAuthSecretName === relayTokenSecretName
    ) {
      invalid("registryAuthSecretName must be distinct from token bindings");
    }
    registryAuthJson = resolveRunnerSecretBinding(
      env,
      registryAuthSecretName,
      "registryAuthSecretName",
      pinnedBindings,
      "registry-json",
    );
    if (registryAuthJson.includes(hostToken)) {
      invalid("registryAuthSecretName value cannot contain the Host token");
    }
  }

  let customClient: { fetch(request: Request): Promise<Response> } | undefined;
  if (rawEntry.serviceBindingName !== undefined) {
    const serviceBindingName = requireMatchedString(
      rawEntry,
      "serviceBindingName",
      SERVICE_BINDING_NAME_PATTERN,
    );
    if (
      serviceBindingName === tokenSecretName ||
      serviceBindingName === relayTokenSecretName ||
      serviceBindingName === registryAuthSecretName
    ) {
      invalid("serviceBindingName cannot reuse a secret binding name");
    }
    customClient = resolveRunnerFetcherBinding(env, serviceBindingName, pinnedBindings);
  }

  const port = optionalBoundedInteger(rawEntry, "port", 1, 65_535);
  let cpu: TakoformContainerCpu | undefined;
  if (rawEntry.cpu !== undefined) {
    if (typeof rawEntry.cpu !== "number" || !ALLOWED_CPU_VALUES.has(rawEntry.cpu)) {
      invalid("cpu must be one of 0.25, 0.5, 1, 2, or 4");
    }
    cpu = rawEntry.cpu as TakoformContainerCpu;
  }
  const memoryMb = optionalBoundedInteger(rawEntry, "memoryMb", 128, 16_384);
  const diskMb = optionalBoundedInteger(rawEntry, "diskMb", 256, 20_480);
  const shutdownGraceSeconds = optionalBoundedInteger(rawEntry, "shutdownGraceSeconds", 5, 900);

  let egressConfig: ReturnType<typeof normalizeTakoformEgressConfig>;
  try {
    egressConfig = normalizeTakoformEgressConfig(rawEntry.egress, rawEntry.egressAllowlist);
  } catch (error) {
    invalid(error instanceof Error ? error.message : "egress configuration is invalid");
  }

  const target = Object.freeze({
    connectionId: common.connectionId,
    ownerAccountId: common.ownerAccountId,
    workspaceId: common.workspaceId,
    executorId: common.executorId,
    imageDigest: common.imageDigest,
  });

  const { executionEvidenceAuthority: _ignored, ...baseProfile } = createDefaultRunnerProfiles(1)[0]!;
  const profile = Object.freeze({
    ...baseProfile,
    name: common.profileName ?? `Customer Runner (${common.label})`,
    substrate: "oci-remote",
    description: "Isolated single-run OCI task executed on an enrolled Takoform Container Host.",
  });

  const controlDb = env.TAKOSUMI_CONTROL_DB;
  const canRunInWorkspace = buildWorkspaceAuthorizer(env, common.ownerAccountId, common.workspaceId);
  const hostFetch: TakoformContainerFetch | undefined = customClient
    ? (input, init) => {
        const request =
          input instanceof Request ? new Request(input, init) : new Request(input, init);
        return customClient!.fetch(request);
      }
    : undefined;

  const readQualifiedConnection = async () => {
    if (!controlDb) return null;
    const store = createCloudflareD1OpenTofuControlStore(storedOwnerDatabase(controlDb), {
      schemaMode: "predeployed",
    });
    const connection = await store.getConnection(common.connectionId);
    if (
      !connection ||
      connection.id !== common.connectionId ||
      connection.ownerAccountId !== common.ownerAccountId
    ) {
      return null;
    }
    const checked = validateTakoformContainerConnection(connection, hostOrigin, { allowWorkersDev });
    if (!checked.ok) return null;
    return connection;
  };

  return Object.freeze({
    approved: Object.freeze({ profileId: common.profileId, target }),
    profile,
    takoform: Object.freeze({
      hostOrigin,
      allowWorkersDev,
      imageRef: pinnedImageRef,
      relayOrigin,
      ...(port !== undefined ? { port } : {}),
      ...(cpu !== undefined ? { cpu } : {}),
      ...(memoryMb !== undefined ? { memoryMb } : {}),
      ...(diskMb !== undefined ? { diskMb } : {}),
      ...(shutdownGraceSeconds !== undefined ? { shutdownGraceSeconds } : {}),
      egress: egressConfig.egress,
      ...(egressConfig.egressAllowlist ? { egressAllowlist: egressConfig.egressAllowlist } : {}),
      ...(hostFetch ? { hostFetch } : {}),
      ...(customClient ? { relayFetch: customClient } : {}),
      async verifyEnrollment(): Promise<boolean> {
        if (common.expiresAt !== undefined && common.expiresAt <= Date.now()) return false;
        try {
          return (await readQualifiedConnection()) !== null;
        } catch {
          return false;
        }
      },
      async resolveCredentials(
        invocation: ConnectionRunnerInvocation,
        control: D1LaunchControl,
      ) {
        const connection = await readQualifiedConnection();
        if (
          !connection ||
          invocation.connectionId !== common.connectionId ||
          invocation.ownerAccountId !== common.ownerAccountId ||
          !control.runLease?.leaseToken
        ) {
          refuseConnectionLaunch();
        }
        const relayToken =
          configuredRelayToken ??
          (await derivePerRunRelayToken(common.profileId, invocation.runId, control.runLease.leaseToken));
        return Object.freeze({
          connection,
          token: hostToken,
          relayToken,
          ...(registryAuthJson !== undefined ? { registryAuthJson } : {}),
        });
      },
    }),
    imagePolicy: buildImagePolicy(common),
    canRunInWorkspace,
    async authorize(invocation, control) {
      if (
        (invocation.computeProvider !== undefined && invocation.computeProvider !== "customer") ||
        invocation.connectionId !== common.connectionId ||
        invocation.ownerAccountId !== common.ownerAccountId ||
        invocation.workspaceId !== common.workspaceId ||
        invocation.executorId !== common.executorId ||
        invocation.imageDigest !== common.imageDigest ||
        invocation.profileId !== common.profileId ||
        (common.expiresAt !== undefined && common.expiresAt <= Date.now()) ||
        !control.runLease?.leaseToken ||
        control.runLease.runId !== invocation.runId ||
        control.signal?.aborted
      ) {
        refuseConnectionLaunch();
      }
      const allowedMember = await canRunInWorkspace(invocation.requestedBy, invocation.workspaceId);
      if (!allowedMember) refuseConnectionLaunch();

      const connection = await readQualifiedConnection().catch(() => null);
      if (!connection || (await stableJsonDigest(connection)) !== invocation.connectionRevision) {
        refuseConnectionLaunch();
      }

      const deadline = Math.min(Date.now() + 900_000, control.deadlineAt ?? Infinity);
      const remainingMs = Math.floor(deadline - Date.now());
      if (!Number.isSafeInteger(remainingMs) || remainingMs <= 0) refuseConnectionLaunch();
      const timeout = AbortSignal.timeout(Math.min(remainingMs, 15_000));
      const signal = control.signal ? AbortSignal.any([control.signal, timeout]) : timeout;

      const qualification = await qualifyTakoformContainerConnection({
        connection,
        token: hostToken,
        expectedHostOrigin: hostOrigin,
        allowWorkersDev,
        ...(hostFetch ? { fetch: hostFetch } : {}),
        signal,
      });
      if (!qualification.ok || signal.aborted || Date.now() >= deadline) {
        refuseConnectionLaunch();
      }

      const approvalDigest = await stableJsonDigest({
        kind: "takosumi.takoform.approval.v1",
        invocation,
        leaseToken: control.runLease.leaseToken,
      });
      return {
        executionApproved: true,
        spendingApproved: true,
        approvalId: `tf-appr-${approvalDigest.slice(7, 39)}`,
        expiresAt: Math.floor(deadline),
      };
    },
  });
}

function parseEntry(
  rawEntry: unknown,
  env: CloudflareWorkerEnv,
  seenProfiles: Set<string>,
  seenExecutors: Set<string>,
  pinnedBindings: [string, unknown][],
): OwnerRunnerRegistration {
  if (!isPlainObject(rawEntry)) invalid("each entry must be a JSON object");
  const kind = rawEntry.kind ?? "remote";
  if (kind === "remote") {
    return parseRemoteEntry(rawEntry, env, seenProfiles, seenExecutors, pinnedBindings);
  }
  if (kind === "takoform") {
    return parseTakoformEntry(rawEntry, env, seenProfiles, seenExecutors, pinnedBindings);
  }
  if (kind === "cloudflare") {
    return parseCloudflareEntry(rawEntry, env, seenProfiles, seenExecutors, pinnedBindings);
  }
  invalid(`unsupported kind ${String(kind)}`);
}

/** One operator-pinned scope for the separately deployed private authority
 * service. It does not require (or receive) the Container host binding. */
export function cloudflareCustomerRunnerAuthorityFor(env: {
  readonly TAKOSUMI_CONTROL_DB?: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"];
  readonly TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER?: string;
}): { options: CustomerRunnerOwnerOptions; host: D1CustomerRunnerHostOption } {
  const raw = env.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER;
  const db = env.TAKOSUMI_CONTROL_DB;
  if (!db || typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > MAX_CONFIG_BYTES) {
    invalid("Cloudflare customer owner requires one bounded pin and Control D1");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { invalid("Cloudflare customer owner pin is malformed"); }
  if (!isPlainObject(parsed) || parsed.kind !== "cloudflare" ||
    Object.keys(parsed).some((key) => !ALLOWED_CLOUDFLARE_ENTRY_KEYS.has(key))) {
    invalid("Cloudflare customer owner requires one closed cloudflare entry");
  }
  const common = parseCommonFields(parsed, "Cloudflare Containers", new Set(), new Set());
  if (parsed.registrationScope !== undefined && parsed.registrationScope !== "account")
    invalid("unsupported Cloudflare Runner registration scope");
  const accountId = requireMatchedString(parsed, "accountId", CLOUDFLARE_ACCOUNT_ID);
  const imageName = requireMatchedString(parsed, "imageName", CLOUDFLARE_IMAGE_NAME);
  const instance = requireMatchedString(parsed, "instance", /^[a-z0-9-]+$/u);
  if (!CLOUDFLARE_INSTANCES.has(instance)) invalid("unsupported Cloudflare Container instance");
  const launchAuthority = cloudflareLaunchAuthority(parsed);
  if (requireMatchedString(parsed, "serviceBindingName", SERVICE_BINDING_NAME_PATTERN) ===
    "CUSTOMER_RUNNER_OWNER") invalid("Cloudflare host binding cannot be the owner authority");
  const target = Object.freeze({ connectionId: common.connectionId,
    ownerAccountId: common.ownerAccountId, workspaceId: common.workspaceId,
    executorId: common.executorId, imageDigest: common.imageDigest });
  const imagePolicy = cloudflareImagePolicy({ TAKOSUMI_CONTROL_DB: db }, common, accountId, launchAuthority);
  const canRunInWorkspace = buildWorkspaceAuthorizer({ TAKOSUMI_CONTROL_DB: db },
    common.ownerAccountId, common.workspaceId);
  // The authority entry creates both pinned profiles for each incoming
  // request, but a profile check uses only one. Do not create a D1 session for
  // the unselected pin. Keep this session local to the selected authority
  // object; the entry constructs new objects for the next request.
  let selectedPrimary: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"];
  const options: CustomerRunnerOwnerOptions = {
    get db() { return selectedPrimary ??= storedOwnerDatabase(db); },
    target, profileId: common.profileId, accountId,
    imageName, instance: instance as CustomerCloudflareRunnerEnvPin["instance"],
    imagePolicy, canRunInWorkspace,
    ...(launchAuthority ? { launchAuthority } : {}),
  };
  const host: D1CustomerRunnerHostOption = {
    hostOptionId: common.profileId, destinationLabel: common.label, target,
    ...(parsed.registrationScope === "account" ? { registrationScope: "account" as const } : {}),
    profileId: common.profileId, imagePolicy, canRunInWorkspace,
  };
  return { options, host };
}

/** A second personal registration is an independent profile over the same
 * reviewed Cloudflare Container host. It never replaces the existing
 * Workspace registration or broadens that profile's scope. */
function assertCloudflareRegistrationPair(value: readonly unknown[]): void {
  if (value.length !== 2 || !value.every(isPlainObject)) invalid("Cloudflare Runner pair must contain two pins");
  const [workspace, account] = value as readonly Record<string, unknown>[];
  if (workspace?.kind !== "cloudflare" || account?.kind !== "cloudflare" ||
    workspace.registrationScope !== undefined || account.registrationScope !== "account" ||
    account.executorId !== "customer.cloudflare.account" ||
    workspace.executorId === account.executorId || workspace.profileId === account.profileId ||
    (account.standardExecutorId !== undefined && account.standardExecutorId !== account.executorId) ||
    (workspace.standardExecutorId !== undefined && workspace.standardExecutorId !== workspace.executorId)) {
    invalid("Cloudflare Runner pair scope or executor is invalid");
  }
  const variable = new Set(["profileId", "executorId", "standardExecutorId", "registrationScope", "label", "profileName"]);
  const keys = new Set([...Object.keys(workspace), ...Object.keys(account)]);
  for (const key of keys) {
    if (variable.has(key)) continue;
    if (workspace[key] !== account[key]) invalid(`Cloudflare Runner pair changes ${key}`);
  }
}

/** One legacy private pin, or the exact Workspace and personal profile pair. */
export function cloudflareCustomerRunnerAuthoritiesFor(env: {
  readonly TAKOSUMI_CONTROL_DB?: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"];
  readonly TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER?: string;
}): readonly ReturnType<typeof cloudflareCustomerRunnerAuthorityFor>[] {
  const raw = env.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER;
  if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > MAX_CONFIG_BYTES) {
    invalid("Cloudflare customer owner requires bounded pins");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { invalid("Cloudflare customer owner pin is malformed"); }
  if (!Array.isArray(parsed)) return [cloudflareCustomerRunnerAuthorityFor(env)];
  assertCloudflareRegistrationPair(parsed);
  const result = parsed.map((pin) => cloudflareCustomerRunnerAuthorityFor({
    ...env, TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(pin),
  }));
  if (result[0]?.options.profileId === result[1]?.options.profileId)
    invalid("Cloudflare Runner pair identity is invalid");
  return result;
}

/**
 * Resolve operator-pinned customer Runner registrations from Worker env.
 *
 * - Unset (`undefined`) or empty JSON array (`"[]"`) returns an empty array (complete no-op).
 * - Host-code `OwnerRunnerRegistration[]` arrays pass through unchanged.
 * - JSON string configs support `kind: "remote"` (default), `kind: "takoform"`
 *   (Edge Forms `Container/2.0.0/`), and the explicit operator-pinned
 *   `kind: "cloudflare"` private host mode. They fail closed against closed keys,
 *   pinned digests, live primary-session D1 workspace membership, explicit `CUSTOMER_RUNNER_*`
 *   fetcher bindings, and `CUSTOMER_RUNNER_TOKEN_*` secret bindings.
 */
export function customerRunnerRegistrationsFor(
  env: CloudflareWorkerEnv,
): readonly OwnerRunnerRegistration[] {
  const raw = env.TAKOSUMI_CUSTOMER_RUNNERS;
  const controlDb = env.TAKOSUMI_CONTROL_DB;
  const hostComposition = env.TAKOSUMI_RUNNER_HOST_COMPOSITION;
  const environment = env.TAKOSUMI_ENVIRONMENT;
  const existing = snapshots.get(env);
  if (existing) {
    if (
      existing.raw !== raw ||
      existing.controlDb !== controlDb ||
      existing.hostComposition !== hostComposition ||
      existing.environment !== environment ||
      existing.bindings.some(([name, binding]) => Reflect.get(env as Record<string, unknown>, name) !== binding)
    ) {
      throw new TypeError("customer Runner composition cannot change");
    }
    return existing.registrations;
  }

  let registrations: readonly OwnerRunnerRegistration[];
  const pinnedBindings: [string, unknown][] = [];
  if (raw === undefined) {
    registrations = EMPTY_REGISTRATIONS;
  } else if (Array.isArray(raw)) {
    registrations = raw.length === 0 ? EMPTY_REGISTRATIONS : raw;
  } else if (typeof raw === "string") {
    if (new TextEncoder().encode(raw).byteLength > MAX_CONFIG_BYTES) {
      invalid("JSON payload exceeds maximum size");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      invalid("malformed JSON");
    }
    if (!Array.isArray(parsed)) invalid("expected a JSON array");
    if (parsed.length > MAX_ENTRIES) invalid(`maximum ${MAX_ENTRIES} customer runners supported`);
    if (parsed.length > 1 && parsed.some((entry) =>
      isPlainObject(entry) && entry.kind === "cloudflare" && entry.registrationScope === "account")) {
      assertCloudflareRegistrationPair(parsed);
    }
    if (parsed.length === 0) {
      registrations = EMPTY_REGISTRATIONS;
    } else {
      if (hostComposition !== undefined) {
        invalid("cannot combine TAKOSUMI_CUSTOMER_RUNNERS with TAKOSUMI_RUNNER_HOST_COMPOSITION");
      }
      const seenProfiles = new Set<string>();
      const seenExecutors = new Set<string>();
      registrations = Object.freeze(
        parsed.map((entry) => parseEntry(entry, env, seenProfiles, seenExecutors, pinnedBindings)),
      );
    }
  } else {
    invalid("must be a JSON string or host-code registration array");
  }

  snapshots.set(
    env,
    Object.freeze({
      raw,
      controlDb,
      hostComposition,
      environment,
      bindings: Object.freeze(pinnedBindings),
      registrations,
    }),
  );
  return registrations;
}
