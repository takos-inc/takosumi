import type { ProviderConnection } from "takosumi-contract/connections";
import { assertHostNotBlocked } from "takosumi-contract/reference/host-blocklist";
import type { LaunchApproval } from "../../core/domains/deploy-control/connection_launch.ts";
import type {
  ConnectionRunnerHost,
  ConnectionRunnerInvocation,
} from "../../core/domains/deploy-control/connection_runner.ts";
import {
  assertRunnerProfileCatalog,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
} from "../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import {
  normalizeCloudflareApiBase,
  qualifyCloudflareContainerConnection,
  validateCloudflareContainerConnection,
  type CloudflareContainerFetch,
} from "../../providers/cloudflare/container-launch.ts";
import { CLOUDFLARE_ACCOUNT_ID_PATTERN } from "../../providers/cloudflare/connection-verification.ts";
import type { CloudflareWorkerEnv, RunnerHostComposition } from "./bindings.ts";
import {
  connectionContainerLauncher,
  type ContainerDriver,
  type ContainerReceipt,
} from "./connection_container_runner.ts";
import type {
  D1LaunchControl,
  D1RunnerRegistration,
  proposeD1CustomerRunner,
} from "./d1_connection_runner.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import { executionEvidenceAuthorityFromEnv } from "./deploy_control_seam.ts";
import type { ContainerHostContext } from "./connection_run_relay.ts";
import { runOwnerReceiptContext } from "./run_owner_receipts.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER } from "../../deploy/shared/runner-task-protocol.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import { STORED_RUN_LEASE_HEADER } from "./stored-service-owner-context.ts";

const PROFILE_ID_PATTERN = /^oci-[a-f0-9]{64}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const APPLICATION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const INSTANCE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const TOKEN_CONTROL_CHAR_PATTERN = /[\u0000-\u0020\u007f]/u;
const SAFE_RELAY_HEADERS = [
  "content-type",
  "x-takosumi-plan-digest",
  "x-takosumi-runner-budget-ms",
  "x-takosumi-private-run-files-sequence",
] as const;
const MAX_API_JSON_BYTES = 65_536;
const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;
const DEFAULT_RECONCILE_TIMEOUT_MS = 15_000;

export interface CloudflareCustomerCredentials {
  readonly connection: ProviderConnection;
  /** Customer Cloudflare API token with Containers launch authority. Never sent into the guest container. */
  readonly token: string;
  /** Optional fallback relay bearer when the Containers API launch receipt omits a per-instance relayToken. */
  readonly relayToken?: string;
}

export interface CloudflareContainerInstanceRecord {
  readonly instanceId: string;
  readonly name: string;
  readonly status: string;
  readonly imageDigest: string;
  readonly invocationDigest: string;
  readonly runId: string;
  readonly profileId: string;
}

export interface CloudflareContainerDriverOptions {
  readonly accountId: string;
  readonly applicationId: string;
  readonly profileId: string;
  readonly imageDigest: string;
  /** Customer-owned relay origin exposing `/v1/instances/<id>/...`; never the operator's `RUNNER` DO. */
  readonly relayOrigin: string;
  readonly apiBaseUrl?: string;
  /** Reviewed image catalog check executed before every launch. */
  readonly imagePolicy: NonNullable<ConnectionRunnerHost["imagePolicy"]>;
  readonly contextForRun: (runId: string) => Promise<ContainerHostContext>;
  readonly resolveCredentials: (
    invocation: ConnectionRunnerInvocation,
    control: D1LaunchControl,
  ) => Promise<CloudflareCustomerCredentials>;
  /** Fetch seam for customer Cloudflare API calls. */
  readonly apiFetch?: CloudflareContainerFetch;
  /** Fetch seam for the customer's Container relay endpoint. */
  readonly relayFetch?: { fetch(request: Request): Promise<Response> };
  readonly launchTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly reconcileTimeoutMs?: number;
  readonly now?: () => number;
}

export interface CloudflareContainerDriver extends ContainerDriver {
  readonly accountId: string;
  readonly applicationId: string;
  readonly profileId: string;
  readonly imageDigest: string;
  inspectInstance(input: {
    readonly token: string;
    readonly invocationDigest: string;
    readonly runId: string;
    readonly signal?: AbortSignal;
  }): Promise<CloudflareContainerInstanceRecord | null>;
  retireInstance(input: {
    readonly token: string;
    readonly instanceId: string;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
}

/** Sanitized driver error: never carries API tokens, relay tokens, or raw provider payloads. */
export class CloudflareContainerDriverError extends Error {
  constructor(
    readonly code:
      | "invalid_configuration"
      | "customer_compute_required"
      | "approval_invalid"
      | "image_untrusted"
      | "connection_not_qualified"
      | "duplicate_instance"
      | "launch_failed"
      | "launch_unconfirmed"
      | "relay_unavailable"
      | "deadline_exceeded",
    message: string,
  ) {
    super(message);
    this.name = "CloudflareContainerDriverError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

function assertBoundedTimeout(value: number | undefined, fallback: number, max: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1_000 || resolved > max) {
    throw new CloudflareContainerDriverError("invalid_configuration", `Invalid ${label}`);
  }
  return resolved;
}

function validateRelayOrigin(origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid customer Container relay origin");
  }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.username || parsed.password) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Customer Container relay origin must be exact https://");
  }
  const host = parsed.hostname.toLowerCase();
  const isBracketedIpv6 = host.startsWith("[") && host.endsWith("]");
  if (
    host.length === 0 ||
    host.endsWith(".") ||
    (!isBracketedIpv6 && !host.includes(".")) ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "api.cloudflare.com" ||
    host.endsWith(".api.cloudflare.com")
  ) {
    throw new CloudflareContainerDriverError(
      "invalid_configuration",
      "Customer Container relay origin must be a public customer HTTPS host",
    );
  }
  try {
    assertHostNotBlocked(host, "Customer Container relay origin");
  } catch {
    throw new CloudflareContainerDriverError(
      "invalid_configuration",
      "Customer Container relay origin host is blocked",
    );
  }
  return origin;
}

function deterministicInstanceName(invocationDigest: string): string {
  return "tks-cf-" + invocationDigest.slice(7, 39);
}

function validRelayToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 4096 &&
    !TOKEN_CONTROL_CHAR_PATTERN.test(value)
  );
}

function allowedRelayPath(
  url: URL,
  method: string,
  invocation: Pick<ConnectionRunnerInvocation, "runId" | "planRunId" | "phase">,
): boolean {
  if (url.search !== "" || url.hash !== "") return false;
  const path = url.pathname;
  if (method === "GET" && path === "/healthz") return true;
  const match = /^\/runs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/.*)?$/.exec(path);
  if (!match) return false;
  const targetId = match[1]!;
  if (invocation.phase === "plan" || invocation.phase === "source_sync" ||
      invocation.phase === "compatibility_check") {
    if (targetId !== invocation.runId || invocation.planRunId !== invocation.runId) return false;
  } else if (targetId !== invocation.runId && targetId !== invocation.planRunId) {
    return false;
  }
  const suffix = match[2] ?? "";
  if (method === "POST" && suffix === "") return true;
  if (invocation.phase === "source_sync") {
    return method === "GET" && suffix === "/artifacts/source-archive";
  }
  if (invocation.phase === "compatibility_check") {
    return method === "PUT" && suffix === "/source-archive/restore";
  }
  if (method === "GET" && /^\/artifacts\/(tfplan|tfplan-json|tf-lockfile|tfstate)$/.test(suffix)) {
    return true;
  }
  if ((invocation.phase === "apply" || invocation.phase === "destroy") && method === "PUT" &&
      suffix === "/provider-lockfile/restore") return true;
  if (method === "PUT" && ["/source-archive/restore", "/artifacts/tfplan", "/artifacts/tfstate"].includes(suffix)) {
    return true;
  }
  if (method === "POST" && suffix === "/plan-state-metadata" && invocation.phase !== "plan") {
    return true;
  }
  return false;
}

function matchesInvocationCandidate(
  candidate: unknown,
  expected: Readonly<{ name: string; invocationDigest: string }>,
): candidate is Record<string, unknown> {
  if (!isRecord(candidate)) return false;
  if (candidate.name === expected.name) return true;
  return isRecord(candidate.metadata) && candidate.metadata.invocationDigest === expected.invocationDigest;
}

interface InspectedInstanceMatches {
  readonly valid: readonly CloudflareContainerInstanceRecord[];
  readonly mismatchedIds: readonly string[];
  readonly hasAnyMismatch: boolean;
}

function parseInstanceRecord(
  candidate: unknown,
  expected: Readonly<{
    name: string;
    imageDigest: string;
    invocationDigest: string;
    runId: string;
    profileId: string;
  }>,
): CloudflareContainerInstanceRecord | null {
  if (!isRecord(candidate)) return null;
  const instanceId = candidate.id;
  const name = candidate.name;
  const status = candidate.status;
  const imageDigest = candidate.image_digest ?? candidate.imageDigest;
  const metadata = isRecord(candidate.metadata) ? candidate.metadata : undefined;
  if (
    typeof instanceId !== "string" ||
    !INSTANCE_ID_PATTERN.test(instanceId) ||
    name !== expected.name ||
    typeof status !== "string" ||
    status.length === 0 ||
    imageDigest !== expected.imageDigest ||
    metadata?.invocationDigest !== expected.invocationDigest ||
    metadata?.runId !== expected.runId ||
    metadata?.profileId !== expected.profileId
  ) {
    return null;
  }
  return Object.freeze({
    instanceId,
    name,
    status,
    imageDigest,
    invocationDigest: expected.invocationDigest,
    runId: expected.runId,
    profileId: expected.profileId,
  });
}

/**
 * Customer-account Cloudflare Containers `ContainerDriver` implementing ADR 0040/0041/0042.
 *
 * Security & billing boundaries:
 * - Enforces `computeProvider: "customer"` (rejects `"operator"`, never bills official compute).
 * - Never touches the operator's `env.RUNNER` / `OpenTofuRunnerObject`.
 * - Re-verifies reviewed `imagePolicy`, static+live Cloudflare Containers token qualification,
 *   and exact account pinning on every launch.
 * - Never forwards the customer's Cloudflare account API token into the guest container or logs.
 * - Prevents duplicate launches on lost responses via deterministic invocation naming + re-query,
 *   and forcefully retires un-dispatched or completed containers on error, abort, or completion.
 */
export function createCloudflareContainerDriver(
  options: CloudflareContainerDriverOptions,
): CloudflareContainerDriver {
  if (!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(options.accountId)) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid Cloudflare accountId");
  }
  if (!APPLICATION_ID_PATTERN.test(options.applicationId)) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid Cloudflare Containers applicationId");
  }
  if (!PROFILE_ID_PATTERN.test(options.profileId)) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid Runner profileId");
  }
  if (!DIGEST_PATTERN.test(options.imageDigest)) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid Runner imageDigest");
  }
  if (!options.imagePolicy || typeof options.imagePolicy.verify !== "function") {
    throw new CloudflareContainerDriverError("invalid_configuration", "Reviewed imagePolicy is required");
  }
  if (typeof options.contextForRun !== "function" || typeof options.resolveCredentials !== "function") {
    throw new CloudflareContainerDriverError("invalid_configuration", "Missing container driver hooks");
  }

  let apiBase: string;
  try {
    apiBase = normalizeCloudflareApiBase(options.apiBaseUrl);
  } catch {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid Cloudflare API base URL");
  }
  const relayOrigin = validateRelayOrigin(options.relayOrigin);
  const launchTimeoutMs = assertBoundedTimeout(options.launchTimeoutMs, DEFAULT_LAUNCH_TIMEOUT_MS, 120_000, "launchTimeoutMs");
  const cleanupTimeoutMs = assertBoundedTimeout(options.cleanupTimeoutMs, DEFAULT_CLEANUP_TIMEOUT_MS, 60_000, "cleanupTimeoutMs");
  const reconcileTimeoutMs = assertBoundedTimeout(options.reconcileTimeoutMs, DEFAULT_RECONCILE_TIMEOUT_MS, 60_000, "reconcileTimeoutMs");
  const now = options.now ?? Date.now;
  const apiFetch: CloudflareContainerFetch = options.apiFetch ?? ((req, init) => globalThis.fetch(req, init));
  const relayClient = options.relayFetch ?? {
    fetch(request: Request): Promise<Response> {
      return globalThis.fetch(request);
    },
  };
  const instancesUrl = `${apiBase}/accounts/${encodeURIComponent(options.accountId)}/containers/applications/${encodeURIComponent(options.applicationId)}/instances`;

  async function inspectMatchingInstances(input: {
    readonly token: string;
    readonly invocationDigest: string;
    readonly runId: string;
    readonly signal?: AbortSignal;
  }): Promise<InspectedInstanceMatches> {
    if (!DIGEST_PATTERN.test(input.invocationDigest) || !INSTANCE_ID_PATTERN.test(input.runId)) {
      return { valid: [], mismatchedIds: [], hasAnyMismatch: false };
    }
    const name = deterministicInstanceName(input.invocationDigest);
    const timeout = AbortSignal.timeout(reconcileTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await apiFetch(`${instancesUrl}?name=${encodeURIComponent(name)}`, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          authorization: `Bearer ${input.token}`,
          accept: "application/json",
        },
      });
    } catch {
      throw new CloudflareContainerDriverError(
        "launch_unconfirmed",
        "Unable to inspect customer Cloudflare Container instance",
      );
    }
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      throw new CloudflareContainerDriverError("launch_unconfirmed", "Unexpected redirect from Cloudflare Containers API");
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { valid: [], mismatchedIds: [], hasAnyMismatch: false };
    }
    if (response.status !== 200 || !isJsonContentType(response.headers.get("content-type"))) {
      await response.body?.cancel().catch(() => {});
      throw new CloudflareContainerDriverError("launch_unconfirmed", "Unable to inspect customer Cloudflare Container instance");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await readBoundedResponseBytes(response, "runner_response", MAX_API_JSON_BYTES, signal),
        ),
      );
    } catch {
      throw new CloudflareContainerDriverError("launch_unconfirmed", "Malformed Cloudflare Containers inspect response");
    }
    if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.result)) {
      throw new CloudflareContainerDriverError("launch_unconfirmed", "Malformed Cloudflare Containers inspect response");
    }
    const expected = {
      name,
      imageDigest: options.imageDigest,
      invocationDigest: input.invocationDigest,
      runId: input.runId,
      profileId: options.profileId,
    };
    const valid: CloudflareContainerInstanceRecord[] = [];
    const mismatchedIds: string[] = [];
    let hasAnyMismatch = false;
    for (const item of payload.result) {
      if (!matchesInvocationCandidate(item, expected)) continue;
      const parsed = parseInstanceRecord(item, expected);
      if (parsed) {
        valid.push(parsed);
      } else {
        hasAnyMismatch = true;
        if (typeof item.id === "string" && INSTANCE_ID_PATTERN.test(item.id)) {
          mismatchedIds.push(item.id);
        }
      }
    }
    return { valid, mismatchedIds, hasAnyMismatch };
  }

  async function inspectInstance(input: {
    readonly token: string;
    readonly invocationDigest: string;
    readonly runId: string;
    readonly signal?: AbortSignal;
  }): Promise<CloudflareContainerInstanceRecord | null> {
    const inspected = await inspectMatchingInstances(input);
    if (inspected.hasAnyMismatch) {
      throw new CloudflareContainerDriverError(
        "image_untrusted",
        "Customer Cloudflare Container instance identity or image digest mismatch",
      );
    }
    if (inspected.valid.length > 1) {
      throw new CloudflareContainerDriverError(
        "duplicate_instance",
        "Multiple customer Container instances matched one invocation",
      );
    }
    return inspected.valid[0] ?? null;
  }

  async function retireAllMatchingInstances(input: {
    readonly token: string;
    readonly invocationDigest: string;
    readonly runId: string;
    readonly knownId?: unknown;
  }): Promise<void> {
    const ids = new Set<string>();
    if (typeof input.knownId === "string" && INSTANCE_ID_PATTERN.test(input.knownId)) {
      ids.add(input.knownId);
    }
    let inspectFailed = false;
    let unretirableMismatch = false;
    try {
      const inspected = await inspectMatchingInstances({
        token: input.token,
        invocationDigest: input.invocationDigest,
        runId: input.runId,
      });
      for (const record of inspected.valid) ids.add(record.instanceId);
      for (const id of inspected.mismatchedIds) ids.add(id);
      if (inspected.hasAnyMismatch && inspected.mismatchedIds.length === 0 && ids.size === 0) {
        unretirableMismatch = true;
      }
    } catch {
      inspectFailed = true;
    }
    let retirementPending = inspectFailed || unretirableMismatch;
    for (const id of ids) {
      const retired = await retireInstance({
        token: input.token,
        instanceId: id,
        invocationDigest: input.invocationDigest,
      });
      if (!retired) retirementPending = true;
    }
    if (retirementPending) {
      console.warn("Customer Cloudflare Container retirement pending", {
        runId: input.runId,
      });
    }
  }

  async function retireInstance(input: {
    readonly token: string;
    readonly instanceId: string;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean> {
    if (!INSTANCE_ID_PATTERN.test(input.instanceId) || !DIGEST_PATTERN.test(input.invocationDigest)) {
      return false;
    }
    const signal = input.signal ?? AbortSignal.timeout(cleanupTimeoutMs);
    try {
      const response = await apiFetch(
        `${instancesUrl}/${encodeURIComponent(input.instanceId)}`,
        {
          method: "DELETE",
          redirect: "manual",
          signal,
          headers: {
            authorization: `Bearer ${input.token}`,
            accept: "application/json",
            "x-takosumi-invocation-digest": input.invocationDigest,
          },
        },
      );
      await response.body?.cancel().catch(() => {});
      if (isRedirectResponse(response)) return false;
      return response.status === 200 || response.status === 204 || response.status === 404;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    accountId: options.accountId,
    applicationId: options.applicationId,
    profileId: options.profileId,
    imageDigest: options.imageDigest,
    inspectInstance,
    retireInstance,
    contextForRun: (runId: string) => options.contextForRun(runId),

    async withTask<T>(
      invocation: ConnectionRunnerInvocation,
      control: D1LaunchControl,
      approval: LaunchApproval,
      use: (
        receipt: ContainerReceipt,
        transport: { fetch(request: Request): Promise<Response> },
      ) => Promise<T>,
    ): Promise<T> {
      // 1. Enforce customer-owned compute (allowlist only undefined / "customer") and exact pin match.
      if (invocation.computeProvider !== undefined && invocation.computeProvider !== "customer") {
        throw new CloudflareContainerDriverError(
          "customer_compute_required",
          "Customer Cloudflare Containers driver refuses non-customer compute invocations",
        );
      }
      if (
        invocation.profileId !== options.profileId ||
        invocation.imageDigest !== options.imageDigest ||
        !INSTANCE_ID_PATTERN.test(invocation.runId) ||
        !INSTANCE_ID_PATTERN.test(invocation.planRunId) ||
        (["plan", "source_sync", "compatibility_check"].includes(invocation.phase)) !==
          (invocation.planRunId === invocation.runId) ||
        !control.runLease?.leaseToken ||
        control.runLease.runId !== invocation.runId
      ) {
        throw new CloudflareContainerDriverError(
          "invalid_configuration",
          "Invocation does not match pinned Cloudflare Container Runner profile",
        );
      }
      const stamp = now();
      if (
        approval.executionApproved !== true ||
        approval.spendingApproved !== true ||
        typeof approval.approvalId !== "string" ||
        approval.approvalId.length === 0 ||
        approval.approvalId.length > 256 ||
        TOKEN_CONTROL_CHAR_PATTERN.test(approval.approvalId) ||
        !Number.isSafeInteger(approval.expiresAt) ||
        approval.expiresAt <= stamp ||
        !Number.isSafeInteger(control.approvalExpiresAt) ||
        control.approvalExpiresAt <= stamp
      ) {
        throw new CloudflareContainerDriverError("approval_invalid", "Valid execution and spend approval is required");
      }
      const expiresAt = Math.floor(
        Math.min(approval.expiresAt, control.approvalExpiresAt, control.deadlineAt ?? Infinity, stamp + 900_000),
      );
      if (expiresAt <= stamp) {
        throw new CloudflareContainerDriverError("deadline_exceeded", "Runner launch deadline already elapsed");
      }
      control.signal?.throwIfAborted();

      // 2. Re-verify reviewed image policy (never boot unreviewed or mismatched image digests).
      const imageReview = await options.imagePolicy
        .verify({
          connectionId: invocation.connectionId,
          ownerAccountId: invocation.ownerAccountId,
          workspaceId: invocation.workspaceId,
          executorId: invocation.executorId,
          imageDigest: invocation.imageDigest,
        })
        .catch(() => undefined);
      if (
        imageReview?.imageDigest !== options.imageDigest ||
        imageReview.trusted !== true ||
        imageReview.compatible !== true
      ) {
        throw new CloudflareContainerDriverError("image_untrusted", "Runner container image failed review policy");
      }

      // 3. Resolve and live-qualify the customer Cloudflare connection (rejects deployment-only tokens
      // and cross-connection/cross-owner mixups without leaking credential material).
      let credentials: CloudflareCustomerCredentials;
      try {
        credentials = await options.resolveCredentials(invocation, control);
      } catch {
        throw new CloudflareContainerDriverError(
          "connection_not_qualified",
          "Unable to resolve customer Cloudflare credentials",
        );
      }
      if (
        !credentials?.connection ||
        credentials.connection.id !== invocation.connectionId ||
        credentials.connection.ownerAccountId !== invocation.ownerAccountId
      ) {
        throw new CloudflareContainerDriverError(
          "connection_not_qualified",
          "Resolved Cloudflare connection does not match invocation owner or connectionId",
        );
      }
      const launchBudgetMs = Math.min(launchTimeoutMs, Math.floor(expiresAt - now()));
      if (launchBudgetMs <= 0) {
        throw new CloudflareContainerDriverError("deadline_exceeded", "Runner launch deadline elapsed");
      }
      const launchTimeout = AbortSignal.timeout(launchBudgetMs);
      const launchSignal = control.signal ? AbortSignal.any([control.signal, launchTimeout]) : launchTimeout;
      const qualification = await qualifyCloudflareContainerConnection({
        connection: credentials.connection,
        token: credentials.token,
        expectedAccountId: options.accountId,
        applicationId: options.applicationId,
        apiBaseUrl: apiBase,
        fetch: apiFetch,
        signal: launchSignal,
        now,
      });
      if (!qualification.ok) {
        throw new CloudflareContainerDriverError(
          "connection_not_qualified",
          `Customer Cloudflare connection cannot launch Containers (${qualification.reason})`,
        );
      }

      await control.checkClaim();
      launchSignal.throwIfAborted();

      // 4. Deterministic instance identity + pre-launch re-query prevents duplicate launches
      // (including existing tampered or mismatched-metadata instances for this invocation).
      const invocationDigest = await stableJsonDigest(invocation);
      const instanceName = deterministicInstanceName(invocationDigest);
      const existing = await inspectMatchingInstances({
        token: credentials.token,
        invocationDigest,
        runId: invocation.runId,
        signal: launchSignal,
      });
      if (existing.hasAnyMismatch) {
        throw new CloudflareContainerDriverError(
          "image_untrusted",
          "Mismatched customer Cloudflare Container instance already exists for this invocation",
        );
      }
      if (existing.valid.length > 0) {
        throw new CloudflareContainerDriverError(
          "duplicate_instance",
          "Customer Cloudflare Container instance already exists for this invocation",
        );
      }

      // 5. Start one isolated single-run container in the customer's Cloudflare account.
      let instanceId: string | undefined;
      let instanceRelayToken: string | undefined;
      try {
        const created = await apiFetch(instancesUrl, {
          method: "POST",
          redirect: "manual",
          signal: launchSignal,
          headers: {
            authorization: `Bearer ${credentials.token}`,
            "content-type": "application/json",
            accept: "application/json",
            "idempotency-key": invocationDigest,
          },
          body: JSON.stringify({
            name: instanceName,
            image_digest: options.imageDigest,
            isolation: "single-run",
            expires_at: expiresAt,
            metadata: {
              invocationDigest,
              profileId: options.profileId,
              runId: invocation.runId,
              planRunId: invocation.planRunId,
              phase: invocation.phase,
              approvalDigest: await stableJsonDigest(approval.approvalId),
            },
          }),
        });
        if (isRedirectResponse(created) || (created.status !== 200 && created.status !== 201)) {
          const status = created.status;
          await created.body?.cancel().catch(() => {});
          if (status === 408 || status >= 500 || isRedirectResponse(created)) {
            throw new CloudflareContainerDriverError("launch_unconfirmed", "Cloudflare Containers launch returned unconfirmed status");
          }
          throw new CloudflareContainerDriverError("launch_failed", "Cloudflare Containers launch was refused");
        }
        if (!isJsonContentType(created.headers.get("content-type"))) {
          await created.body?.cancel().catch(() => {});
          throw new CloudflareContainerDriverError("launch_unconfirmed", "Malformed Cloudflare Containers launch response");
        }
        const rawPayload = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            await readBoundedResponseBytes(created, "runner_response", MAX_API_JSON_BYTES, launchSignal),
          ),
        );
        if (!isRecord(rawPayload) || rawPayload.success !== true || !isRecord(rawPayload.result)) {
          throw new CloudflareContainerDriverError("launch_unconfirmed", "Malformed Cloudflare Containers launch response");
        }
        const parsed = parseInstanceRecord(rawPayload.result, {
          name: instanceName,
          imageDigest: options.imageDigest,
          invocationDigest,
          runId: invocation.runId,
          profileId: options.profileId,
        });
        if (!parsed) {
          // Force-retire both the reported id (if present) and any matching/tampered
          // instance found via re-query (covers missing/omitted result.id too).
          await retireAllMatchingInstances({
            token: credentials.token,
            invocationDigest,
            runId: invocation.runId,
            knownId: rawPayload.result.id,
          });
          throw new CloudflareContainerDriverError(
            "image_untrusted",
            "Customer Cloudflare Container instance identity or image digest mismatch",
          );
        }
        instanceId = parsed.instanceId;
        const candidateRelayToken = rawPayload.result.relay_token ?? rawPayload.result.relayToken ?? credentials.relayToken;
        if (!validRelayToken(candidateRelayToken) || candidateRelayToken === credentials.token) {
          const retired = await retireInstance({
            token: credentials.token,
            instanceId,
            invocationDigest,
          });
          if (!retired) {
            console.warn("Customer Cloudflare Container retirement pending", {
              runId: invocation.runId,
            });
          }
          throw new CloudflareContainerDriverError(
            "launch_failed",
            "Customer Cloudflare Container did not issue a distinct instance relay token",
          );
        }
        instanceRelayToken = candidateRelayToken;
      } catch (error) {
        if (error instanceof CloudflareContainerDriverError && error.code !== "launch_unconfirmed") {
          throw error;
        }
        // Lost/ambiguous launch reply (including HTTP 408/5xx/malformed payload):
        // re-query by invocation identity and force-retire every matching container
        // (including tampered/mismatched metadata records), never starting a second one.
        await retireAllMatchingInstances({
          token: credentials.token,
          invocationDigest,
          runId: invocation.runId,
        });
        throw new CloudflareContainerDriverError(
          "launch_unconfirmed",
          "Customer Cloudflare Container launch response was lost",
        );
      }

      // 6. Relay single-run OpenTofu traffic to the customer's Container instance.
      let submitted = false;
      let completed = false;
      let providerLockRestoreAttempted = false;
      try {
        await control.checkClaim();
        const receipt: ContainerReceipt = Object.freeze({
          runId: invocation.runId,
          profileId: options.profileId,
          imageDigest: options.imageDigest,
          isolation: "single-run",
        });
        const boundInstanceId = instanceId;
        const boundRelayToken = instanceRelayToken;
        const result = await use(receipt, {
          async fetch(request: Request): Promise<Response> {
            const parsedUrl = new URL(request.url);
            const path = parsedUrl.pathname;
            if (!allowedRelayPath(parsedUrl, request.method, invocation) || request.headers.has(STORED_RUN_LEASE_HEADER)) {
              throw new CloudflareContainerDriverError("relay_unavailable", "Disallowed Container relay request");
            }
            if (request.method !== "GET" && now() >= expiresAt) {
              throw new CloudflareContainerDriverError("deadline_exceeded", "Runner container lease expired");
            }
            if (request.signal?.aborted) {
              throw new CloudflareContainerDriverError("relay_unavailable", "Customer Cloudflare Container relay request aborted");
            }
            const isRunSubmit = request.method === "POST" && /^\/runs\/[^/]+$/.test(path);
            if (isRunSubmit && submitted) {
              throw new CloudflareContainerDriverError("relay_unavailable", "Duplicate run submission refused");
            }
            if (request.method === "PUT" && path.endsWith("/provider-lockfile/restore") &&
              ((invocation.phase !== "apply" && invocation.phase !== "destroy") || submitted || providerLockRestoreAttempted ||
                request.headers.has(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER))) {
              throw new CloudflareContainerDriverError("relay_unavailable", "Provider lock restore is not an admitted preparation");
            }
            const headers = new Headers();
            for (const name of SAFE_RELAY_HEADERS) {
              const value = request.headers.get(name);
              if (value !== null) headers.set(name, value);
            }
            headers.delete(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER);
            const lockDigest = isRunSubmit &&
              (invocation.phase === "apply" || invocation.phase === "destroy")
              ? request.headers.get(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER) : null;
            if (lockDigest !== null) {
              if (!/^sha256:[a-f0-9]{64}$/u.test(lockDigest)) {
                throw new CloudflareContainerDriverError("relay_unavailable", "Provider lock restore marker is invalid");
              }
              headers.set(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER, lockDigest);
            }
            // Only the per-instance relay token crosses to the customer relay;
            // the customer's Cloudflare account API token never leaves the host.
            headers.set("authorization", `Bearer ${boundRelayToken}`);
            headers.set("x-takosumi-container-instance", boundInstanceId);
            headers.set("x-takosumi-invocation-digest", invocationDigest);
            const outgoing = new Request(
              `${relayOrigin}/v1/instances/${encodeURIComponent(boundInstanceId)}${path}`,
              {
                method: request.method,
                headers,
                redirect: "manual",
                signal: request.signal,
                body: request.body,
                duplex: "half",
              } as RequestInit,
            );
            // Flip `submitted` only after all local validation/deadline/request construction succeeds.
            if (isRunSubmit) {
              submitted = true;
            }
            if (request.method === "PUT" && path.endsWith("/provider-lockfile/restore")) {
              providerLockRestoreAttempted = true;
            }
            let response: Response;
            try {
              response = await relayClient.fetch(outgoing);
            } catch {
              throw new CloudflareContainerDriverError(
                "relay_unavailable",
                "Customer Cloudflare Container relay request failed",
              );
            }
            if (isRedirectResponse(response)) {
              await response.body?.cancel().catch(() => {});
              throw new CloudflareContainerDriverError("relay_unavailable", "Unexpected redirect from customer Container relay");
            }
            return response;
          },
        });
        completed = true;
        return result;
      } finally {
        // Source reads do not mutate deployment state. Their one-time launch
        // claim prevents replay after an unknown result, so reclaim the task.
        // Indeterminate Apply/Destroy retains its instance for reconciliation.
        if (!submitted || completed ||
            ["plan", "source_sync", "compatibility_check"].includes(invocation.phase)) {
          const retired = await retireInstance({
            token: credentials.token,
            instanceId,
            invocationDigest,
          });
          if (!retired) {
            console.warn("Customer Cloudflare Container retirement pending", {
              runId: invocation.runId,
            });
          }
        }
      }
    },
  });
}

/**
 * Convenience composition binding a customer Cloudflare Containers driver into
 * `connectionContainerLauncher` plus a fail-closed `launchVerifier` suitable for
 * `d1ConnectionRunnerComposition` / `createConnectionRunner`.
 */
export function cloudflareCustomerContainerLauncher(
  env: CloudflareWorkerEnv,
  options: CloudflareContainerDriverOptions & {
    readonly verifyEnrollment?: () => Promise<boolean>;
  },
): {
  readonly driver: CloudflareContainerDriver;
  readonly withIsolatedRunner: D1RunnerRegistration["host"]["withIsolatedRunner"];
  readonly launchVerifier?: NonNullable<D1RunnerRegistration["host"]["launchVerifier"]>;
} {
  const driver = createCloudflareContainerDriver(options);
  const withIsolatedRunner = connectionContainerLauncher(env, driver);
  // Only expose launchVerifier when an explicit enrollment verifier is supplied;
  // otherwise createConnectionRunner enforces `runner.oci.launch` directly on the connection.
  const launchVerifier = options.verifyEnrollment
    ? Object.freeze({
        profileId: options.profileId,
        imageDigest: options.imageDigest,
        async verify(): Promise<boolean> {
          try {
            return (await options.verifyEnrollment!()) === true;
          } catch {
            return false;
          }
        },
      })
    : undefined;
  return {
    driver,
    withIsolatedRunner,
    ...(launchVerifier ? { launchVerifier } : {}),
  };
}

type ApprovedCustomerTarget = Awaited<ReturnType<typeof proposeD1CustomerRunner>>;

export interface CloudflareCustomerRunnerRegistration {
  readonly approved: ApprovedCustomerTarget;
  readonly profile: Omit<D1RunnerRegistration["profile"], "executionEvidenceAuthority">;
  readonly cloudflare: Omit<
    CloudflareContainerDriverOptions,
    "profileId" | "imageDigest" | "imagePolicy" | "contextForRun"
  > & {
    readonly verifyEnrollment?: () => Promise<boolean>;
  };
  readonly imagePolicy: NonNullable<D1RunnerRegistration["host"]["imagePolicy"]>;
  readonly canRunInWorkspace: D1RunnerRegistration["host"]["canRunInWorkspace"];
  readonly authorize: D1RunnerRegistration["host"]["authorize"];
}

/**
 * `RunnerHostComposition` builder mirroring `customerRunnerComposition` /
 * `ownerRunnerComposition` for customer Cloudflare Containers runners.
 *
 * - Enforces operator release pins (`executionEvidenceAuthorityFromEnv(env)`).
 * - Refuses operator compute (`target.computeProvider !== undefined`), the default
 *   operator executor ID, and duplicate profile/executor registrations.
 * - Binds execution receipts to the dispatching RunOwner's `storage` and refuses
 *   execution on API-only requests where `storage` is absent.
 */
export function cloudflareCustomerRunnerComposition(
  env: CloudflareWorkerEnv,
  registrations: readonly CloudflareCustomerRunnerRegistration[],
  storage?: ContainerHostContext["storage"],
): RunnerHostComposition {
  const release = executionEvidenceAuthorityFromEnv(env);
  if (!release) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Customer Runner requires release pins");
  }
  if (!Array.isArray(registrations) || registrations.length === 0 || env.TAKOSUMI_RUNNER_HOST_COMPOSITION) {
    throw new CloudflareContainerDriverError("invalid_configuration", "Invalid customer Cloudflare Container catalog");
  }
  const reservedExecutors = new Set<string>([DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID]);
  const seenProfiles = new Set<string>();
  const profiles: D1RunnerRegistration["profile"][] = [];
  const connectionRunners: Omit<D1RunnerRegistration, "profile">[] = [];

  for (const registration of registrations) {
    const { profileId, target } = registration.approved;
    const { executorId, imageDigest, workspaceId } = target;
    if (
      !PROFILE_ID_PATTERN.test(profileId) ||
      seenProfiles.has(profileId) ||
      reservedExecutors.has(executorId) ||
      target.computeProvider !== undefined ||
      !DIGEST_PATTERN.test(imageDigest) ||
      !registration.imagePolicy ||
      typeof registration.canRunInWorkspace !== "function" ||
      typeof registration.authorize !== "function"
    ) {
      throw new CloudflareContainerDriverError(
        "invalid_configuration",
        "Invalid customer Cloudflare Container registration",
      );
    }
    seenProfiles.add(profileId);
    reservedExecutors.add(executorId);

    const contextForRun = async (runId: string): Promise<ContainerHostContext> => {
      if (!storage) {
        throw new CloudflareContainerDriverError("invalid_configuration", "Customer Runner requires a RunOwner");
      }
      return runOwnerReceiptContext(storage, workspaceId, runId);
    };

    const verifyEnrollment = async (): Promise<boolean> => {
      const controlDb = env.TAKOSUMI_CONTROL_DB;
      if (!controlDb) return false;
      try {
        const store = createCloudflareD1OpenTofuControlStore(storedOwnerDatabase(controlDb), {
          schemaMode: "predeployed",
        });
        const connection = await store.getConnection(target.connectionId);
        if (
          !connection ||
          connection.id !== target.connectionId ||
          connection.ownerAccountId !== target.ownerAccountId
        ) {
          return false;
        }
        const checked = validateCloudflareContainerConnection(
          connection,
          registration.cloudflare.accountId,
          registration.cloudflare.now,
        );
        if (!checked.ok) return false;
        if (registration.cloudflare.verifyEnrollment) {
          return (await registration.cloudflare.verifyEnrollment()) === true;
        }
        return true;
      } catch {
        return false;
      }
    };

    const launcher = cloudflareCustomerContainerLauncher(env, {
      ...registration.cloudflare,
      verifyEnrollment,
      profileId,
      imageDigest,
      imagePolicy: registration.imagePolicy,
      contextForRun,
    });

    const profile: D1RunnerRegistration["profile"] = {
      ...registration.profile,
      id: profileId,
      executorId,
      executionEvidenceAuthority: {
        ...release,
        executorArtifact: { digest: imageDigest as `sha256:${string}`, immutable: true as const },
      },
    };
    profiles.push(profile);
    connectionRunners.push({
      target: Object.freeze({ ...target }),
      host: {
        withIsolatedRunner: launcher.withIsolatedRunner,
        launchVerifier: launcher.launchVerifier!,
        imagePolicy: registration.imagePolicy,
        canRunInWorkspace: registration.canRunInWorkspace,
        async authorize(input, control) {
          if (input.workspaceId !== workspaceId) {
            throw new CloudflareContainerDriverError("invalid_configuration", "Customer Runner scope unavailable");
          }
          await contextForRun(input.runId);
          return registration.authorize(input, control);
        },
      },
    });
  }

  assertRunnerProfileCatalog(profiles, { rejectUnknownKeys: true });
  return { profiles, connectionRunners };
}
