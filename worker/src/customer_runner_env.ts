import type { ConnectionRunnerTarget } from "../../core/domains/deploy-control/connection_runner.ts";
import {
  createDefaultRunnerProfiles,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
} from "../../core/domains/deploy-control/runner_profiles.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import type { OwnerRunnerRegistration } from "./customer_runner_registration.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";

const MAX_CONFIG_BYTES = 32_768;
const MAX_ENTRIES = 16;
const PROFILE_ID_PATTERN = /^oci-[a-f0-9]{64}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const EXECUTOR_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const LABEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,63}$/;
/** Dedicated prefix allowlist: prevents customer traffic from ever reaching internal platform bindings. */
const SERVICE_BINDING_NAME_PATTERN = /^CUSTOMER_RUNNER_[A-Z0-9_]{1,48}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

const ALLOWED_ENTRY_KEYS = new Set([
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
]);

export interface CustomerRunnerEnvPin {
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
}

type Snapshot = Readonly<{
  raw: unknown;
  controlDb: unknown;
  hostComposition: unknown;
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

function parseEntry(
  rawEntry: unknown,
  env: CloudflareWorkerEnv,
  seenProfiles: Set<string>,
  seenExecutors: Set<string>,
  pinnedBindings: [string, unknown][],
): OwnerRunnerRegistration {
  if (!isPlainObject(rawEntry)) invalid("each entry must be a JSON object");
  for (const key of Object.keys(rawEntry)) {
    if (!ALLOWED_ENTRY_KEYS.has(key)) invalid(`unknown key ${key}`);
  }
  const profileId = requireMatchedString(rawEntry, "profileId", PROFILE_ID_PATTERN);
  const connectionId = requireMatchedString(rawEntry, "connectionId", IDENTIFIER_PATTERN);
  const ownerAccountId = requireMatchedString(rawEntry, "ownerAccountId", IDENTIFIER_PATTERN);
  const workspaceId = requireMatchedString(rawEntry, "workspaceId", IDENTIFIER_PATTERN);
  const executorId = requireMatchedString(rawEntry, "executorId", EXECUTOR_ID_PATTERN);
  const imageDigest = requireMatchedString(rawEntry, "imageDigest", DIGEST_PATTERN);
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
  if (executorId === DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID) {
    invalid("executorId cannot reuse the default runner executor");
  }
  if (seenProfiles.has(profileId)) invalid(`duplicate profileId ${profileId}`);
  if (seenExecutors.has(executorId)) invalid(`duplicate executorId ${executorId}`);
  seenProfiles.add(profileId);
  seenExecutors.add(executorId);

  const label = rawEntry.label === undefined
    ? "Docker"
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

  const client = resolveRunnerFetcherBinding(env, serviceBindingName, pinnedBindings);
  const target = Object.freeze({
    connectionId,
    ownerAccountId,
    workspaceId,
    executorId,
    imageDigest,
  });

  const { executionEvidenceAuthority: _ignored, ...baseProfile } = createDefaultRunnerProfiles(1)[0]!;
  const profile = Object.freeze({
    ...baseProfile,
    name: profileName ?? `Customer Runner (${label})`,
    substrate: "oci-remote",
    description: "Isolated single-run OCI task executed on an enrolled customer Runner host.",
  });

  const imagePolicy = Object.freeze({
    standardExecutorId,
    standardImageDigest,
    label,
    async verify(candidate: ConnectionRunnerTarget) {
      const ok =
        candidate.computeProvider === undefined &&
        candidate.connectionId === connectionId &&
        candidate.ownerAccountId === ownerAccountId &&
        candidate.workspaceId === workspaceId &&
        candidate.executorId === executorId &&
        candidate.imageDigest === imageDigest &&
        (expiresAt === undefined || expiresAt > Date.now());
      return {
        imageDigest: candidate.imageDigest,
        trusted: ok,
        compatible: ok,
      };
    },
  });

  const controlDb = env.TAKOSUMI_CONTROL_DB;
  const canRunInWorkspace = async (
    accountId: string,
    candidateWorkspaceId: string,
  ): Promise<boolean> => {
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

  return Object.freeze({
    approved: Object.freeze({ profileId, target }),
    profile,
    remote: Object.freeze({ origin: remoteOrigin, client }),
    imagePolicy,
    canRunInWorkspace,
    authorize: "task-owner" as const,
  });
}

/**
 * Resolve operator-pinned customer Runner registrations from Worker env.
 *
 * - Unset (`undefined`) or empty JSON array (`"[]"`) returns an empty array (complete no-op).
 * - Host-code `OwnerRunnerRegistration[]` arrays pass through unchanged.
 * - JSON string configs are strictly validated fail-closed against closed keys,
 *   pinned digests, live primary-session D1 workspace membership, and an explicit
 *   `CUSTOMER_RUNNER_*` Worker `{ fetch }` binding (mTLS Fetchers and Workers VPC Services).
 */
export function customerRunnerRegistrationsFor(
  env: CloudflareWorkerEnv,
): readonly OwnerRunnerRegistration[] {
  const raw = env.TAKOSUMI_CUSTOMER_RUNNERS;
  const controlDb = env.TAKOSUMI_CONTROL_DB;
  const hostComposition = env.TAKOSUMI_RUNNER_HOST_COMPOSITION;
  const existing = snapshots.get(env);
  if (existing) {
    if (
      existing.raw !== raw ||
      existing.controlDb !== controlDb ||
      existing.hostComposition !== hostComposition ||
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
      bindings: Object.freeze(pinnedBindings),
      registrations,
    }),
  );
  return registrations;
}
