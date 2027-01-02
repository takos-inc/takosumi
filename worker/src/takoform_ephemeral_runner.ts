import { operatorExecution, type ApprovedPreparation } from "./operator_execution.ts";
import type { ProviderConnection } from "takosumi-contract/connections";
import { assertHostNotBlocked } from "takosumi-contract/reference/host-blocklist";
import type { AccountResourceReader } from "../../core/domains/account-resources/read.ts";
import { OpenTofuControllerError } from "../../core/domains/deploy-control/errors.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../providers/credential-recipes.generated.ts";
import {
  normalizeTakoformHostOrigin,
  TAKOFORM_CONTAINER_FORM_URL,
  TAKOFORM_PROVIDER_SOURCES,
  validatePinnedOciImageRef,
} from "../../providers/takoform/container-launch.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import { parseTakoformV1PresetHosts } from "../../core/api/takoform_v1_direct_login.ts";

export const REMOTE_RUNNER_URL_HEADER = "x-takosumi-remote-runner-url";
export const REMOTE_RUNNER_AUTH_HEADER = "x-takosumi-remote-runner-auth";

const RUNNER_AUTH_SECRET_NAME = "TAKOSUMI_RUNNER_AUTH_TOKEN";
const TAKOFORM_PROVIDER_SOURCE_SET = new Set<string>(TAKOFORM_PROVIDER_SOURCES);
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_CREATE_TIMEOUT_MS = 150_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 45_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;

function takoformV1EnvNames(): {
  readonly endpointEnv: string;
  readonly tokenEnv: string;
  readonly allowanceIdEnv?: string;
} {
  const recipe = REFERENCE_CREDENTIAL_RECIPES.find((entry) => entry.id === "takoform-v1");
  const envMap = recipe?.authModes?.token?.env ?? {};
  let endpointEnv: string | undefined;
  let tokenEnv: string | undefined;
  let allowanceIdEnv: string | undefined;
  for (const [envName, binding] of Object.entries(envMap)) {
    if (binding.from === "value" && binding.name === "endpoint") endpointEnv = envName;
    else if (binding.from === "secret" && binding.name === "token") tokenEnv = envName;
    else if (binding.from === "value" && binding.name === "allowance_id") allowanceIdEnv = envName;
  }
  if (!endpointEnv || !tokenEnv) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Takoform v1 credential recipe is missing endpoint or token env declarations.",
      { reason: "runner_connection_unavailable" },
    );
  }
  return { endpointEnv, tokenEnv, allowanceIdEnv };
}

export interface TakoformEphemeralRunnerLease {
  readonly runnerUrl: string;
  readonly runnerAuthToken: string;
  readonly resourceUid: string;
  cleanup(): Promise<void>;
}

export interface TakoformEphemeralRunnerProvisionInput {
  readonly workspaceId?: string;
  readonly capsuleId?: string;
  readonly runId: string;
  readonly runLease?: { readonly runId: string; readonly leaseToken: string };
  readonly action: string;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}

export interface TakoformEphemeralRunnerManager {
  readonly review?: ReturnType<typeof operatorExecution>["review"];
  readonly reviewInitialInstallBudget?: ReturnType<typeof operatorExecution>["reviewInitialInstallBudget"];
  readonly reviewPreparedInstall?: ReturnType<typeof operatorExecution>["reviewPreparedInstall"];
  provisionForWorkspace(
    input: TakoformEphemeralRunnerProvisionInput,
  ): Promise<TakoformEphemeralRunnerLease>;
}

export interface TakoformRunnerCredentialVault {
  mint(
    workspaceId: string,
    providers: readonly string[],
    options?: { readonly connectionIds?: readonly string[] },
  ): Promise<{ readonly env: Readonly<Record<string, string>> }>;
}

export interface CreateTakoformEphemeralRunnerManagerOptions {
  readonly env: Pick<
    CloudflareWorkerEnv,
    | "TAKOSUMI_ENVIRONMENT"
    | "TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN"
    | "TAKOSUMI_TAKOFORM_RUNNER_MODE"
    | "TAKOSUMI_TAKOFORM_RUNNER_IMAGE"
    | "TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS"
  >;
  readonly store: Pick<OpenTofuControlStore, "listConnections" | "getCapsule"> &
    Partial<Pick<OpenTofuControlStore, "getWorkspace">>;
  readonly accountResourceReader?: Pick<AccountResourceReader, "listConnections">;
  readonly vault: TakoformRunnerCredentialVault;
  readonly reviewedExecution?: Pick<Parameters<typeof operatorExecution>[0], "binding" | "profile" | "vault"> & {
    readonly approved: (input: TakoformEphemeralRunnerProvisionInput, actor: string) => Promise<ApprovedPreparation | undefined>;
  };
  /** Source sync has no Capsule Run assignment; require the persisted choice before paid launch. */
  readonly authorizeSourceSync?: (runId: string, workspaceId: string, leaseToken?: string) => Promise<string | undefined>;
  readonly authorizeCompatibilityCheck?: (runId: string, workspaceId: string, leaseToken?: string) => Promise<string | undefined>;
  readonly authorizeCapsuleRun?: (capsuleId: string, workspaceId: string) => Promise<string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly createTimeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function takoformRunnerRequired(
  env: Pick<CloudflareWorkerEnv, "TAKOSUMI_TAKOFORM_RUNNER_MODE">,
): boolean {
  return env.TAKOSUMI_TAKOFORM_RUNNER_MODE === "required";
}

/** Operator-owned presentation only. A preset label never grants a launch or spend. */
export function configuredTakoformRunnerHost(
  env: Pick<CloudflareWorkerEnv,
    "TAKOSUMI_ENVIRONMENT" | "TAKOSUMI_TAKOFORM_RUNNER_MODE" | "TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS">,
) {
  if (!takoformRunnerRequired(env)) return undefined;
  const hosts = parseTakoformV1PresetHosts(env.TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS, {
    allowWorkersDev: env.TAKOSUMI_ENVIRONMENT === "staging",
  }).filter((preset) => preset.autoConnect === true);
  if (hosts.length > 1) throw new Error("Configure one autoConnect Host for the default Takoform Runner");
  return hosts[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

function isTakoformConnection(connection: ProviderConnection): boolean {
  if (connection.status !== "verified") return false;
  if (connection.expiresAt) {
    const expiry = Date.parse(connection.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) return false;
  }
  return isTakoformIdentity(connection);
}

function isTakoformIdentity(connection: ProviderConnection): boolean {
  return connection.credentialRecipe?.id === "takoform-v1" ||
    TAKOFORM_PROVIDER_SOURCE_SET.has(connection.providerSource);
}

function connectionHostOrigin(connection: ProviderConnection): string | undefined {
  const raw = connection.scopeHints?.providerSettings?.endpoint ??
    connection.scopeHints?.providerConfig?.endpoint;
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function selectRunnerConnection(
  connections: readonly ProviderConnection[], workspaceId: string | undefined,
  host?: { readonly id: string; readonly endpoint: string },
): ProviderConnection | undefined {
  const candidates = connections.filter((connection) =>
    isTakoformConnection(connection) &&
    ((connection.scope === "workspace" && connection.workspaceId === workspaceId) ||
      connection.scope === "personal") &&
    (!host || connectionHostOrigin(connection) === host.endpoint));
  // Never spend through whichever verified credential happens to be first.
  if (candidates.length > 1) throw new OpenTofuControllerError(
    "failed_precondition", "Multiple verified connections match the execution Host. Remove or reconnect the duplicate before running.",
    { reason: "runner_connection_ambiguous" },
  );
  return candidates[0];
}

function missingRunnerConnection(
  connections: readonly ProviderConnection[], workspaceId: string | undefined,
  host?: { readonly id: string; readonly endpoint: string },
): OpenTofuControllerError {
  const scoped = connections.filter((connection) => connection.status !== "revoked" &&
    isTakoformIdentity(connection) &&
    ((connection.scope === "workspace" && connection.workspaceId === workspaceId) ||
      connection.scope === "personal"));
  if (host && scoped.some((connection) => connection.scopeHints?.providerSettings?.presetId === host.id &&
    connectionHostOrigin(connection) !== host.endpoint)) {
    return new OpenTofuControllerError("failed_precondition",
      "The saved execution connection points to another Host. Reconnect the configured Host before running.",
      { reason: "runner_connection_host_mismatch" });
  }
  const related = scoped.filter((connection) => !host || connectionHostOrigin(connection) === host.endpoint);
  const expired = related.some((connection) => connection.status === "expired" ||
    (connection.expiresAt !== undefined && !(Date.parse(connection.expiresAt) > Date.now())));
  if (expired) return new OpenTofuControllerError("failed_precondition",
    "The execution Host connection has expired. Reconnect it before running.",
    { reason: "runner_connection_expired" });
  if (related.length > 0) return new OpenTofuControllerError("failed_precondition",
    "The execution Host connection is not verified. Reconnect and verify it before running.",
    { reason: "runner_connection_unverified" });
  return new OpenTofuControllerError("failed_precondition",
    "Connect the configured execution Host before running. Billing approval is a separate step.",
    { reason: "takoserver_connection_required" });
}

function billingUrlFor(accountOrigin: string | undefined, hostOrigin: string): string {
  const raw = accountOrigin?.trim().replace(/\/$/u, "");
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:") return `${parsed.origin}/account`;
    } catch {
      // fall through
    }
  }
  return `${hostOrigin}/account`;
}

function paymentRequiredError(message: string): OpenTofuControllerError {
  return new OpenTofuControllerError("failed_precondition", message, {
    reason: "payment_required",
  });
}

function randomBearerToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function deterministicRunnerName(runId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(runId),
  );
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `tks-run-${hex.slice(0, 16)}`;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function extractContainerOffering(
  payload: unknown,
): { readonly id: string; readonly revision: string } | undefined {
  const items = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.items)
      ? payload.items
      : isRecord(payload) && Array.isArray(payload.offerings)
        ? payload.offerings
        : [];
  const matching = items.filter((item) => isRecord(item) && item.form === TAKOFORM_CONTAINER_FORM_URL);
  if (matching.length !== 1 || (isRecord(payload) && payload.nextCursor)) return undefined;
  for (const item of matching) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id : undefined;
    const revision = typeof item.revision === "string" ? item.revision : undefined;
    if (id && revision && IDENTIFIER_PATTERN.test(id) && IDENTIFIER_PATTERN.test(revision)) {
      return { id, revision };
    }
  }
  return undefined;
}

function extractAllowanceId(payload: unknown): string | undefined {
  const items = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.items)
      ? payload.items
      : isRecord(payload) && Array.isArray(payload.allowances)
        ? payload.allowances
        : [];
  if (items.length !== 1 || (isRecord(payload) && payload.nextCursor)) return undefined;
  for (const item of items) {
    if (!isRecord(item) || item.status !== "active") continue;
    if (typeof item.id === "string" && IDENTIFIER_PATTERN.test(item.id)) {
      return item.id;
    }
  }
  return undefined;
}

function validateRunnerPublicUrl(rawUrl: unknown, allowWorkersDev: boolean): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!allowWorkersDev && (hostname === "workers.dev" || hostname.endsWith(".workers.dev"))) {
    return undefined;
  }
  try {
    assertHostNotBlocked(hostname, "Takoserver runner URL");
  } catch {
    return undefined;
  }
  return parsed.origin;
}

function boundedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1_000, timeoutMs));
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
}

export function createTakoformEphemeralRunnerManager(
  options: CreateTakoformEphemeralRunnerManagerOptions,
): TakoformEphemeralRunnerManager {
  const rawImage = options.env.TAKOSUMI_TAKOFORM_RUNNER_IMAGE?.trim();
  if (!rawImage) {
    throw new Error("TAKOSUMI_TAKOFORM_RUNNER_IMAGE is required when TAKOSUMI_TAKOFORM_RUNNER_MODE=required");
  }
  const pinnedImage = validatePinnedOciImageRef(rawImage);
  const allowWorkersDev = options.env.TAKOSUMI_ENVIRONMENT === "staging";
  const runnerHost = configuredTakoformRunnerHost(options.env);
  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const createTimeoutMs = Math.max(1_000, options.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS);
  const healthTimeoutMs = Math.max(1_000, options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);
  const cleanupTimeoutMs = Math.max(1_000, options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  async function selectConnection(approvedAccountId: string, workspaceId?: string) {
    const connections = workspaceId ? await options.store.listConnections(workspaceId) : [];
    const observed = [...connections];
    if (options.accountResourceReader) {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const owned = await options.accountResourceReader.listConnections(approvedAccountId,
          { limit: 50, ...(cursor ? { cursor } : {}) });
        observed.push(...owned.items.filter((item) => item.scope === "personal"));
        if (!owned.nextCursor) break;
        if (page === 9 || owned.nextCursor === cursor) {
          throw new OpenTofuControllerError("failed_precondition",
            "The execution Host connection list is incomplete. Retry after checking connections.",
            { reason: "runner_connection_unavailable" });
        }
        cursor = owned.nextCursor;
      }
    }
    const connection = selectRunnerConnection(observed, workspaceId, runnerHost);
    if (!connection) {
      throw missingRunnerConnection(observed, workspaceId, runnerHost);
    }
    return connection;
  }

  const reviewed = runnerHost && options.reviewedExecution ? operatorExecution({
    ...options.reviewedExecution,
    environment: options.env.TAKOSUMI_ENVIRONMENT,
    organizationScoped: options.env.TAKOSUMI_ENVIRONMENT === "production",
    ...takoformV1EnvNames(),
    image: pinnedImage.imageRef,
    endpoint: runnerHost.endpoint,
    select: ({ accountId, workspaceId }) => selectConnection(accountId, workspaceId),
  }) : undefined;

  async function discoverBaseUrl(hostOrigin: string, signal: AbortSignal): Promise<string> {
    const response = await fetcher(`${hostOrigin}/.well-known/takoform`, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { accept: "application/json" },
    });
    if (isRedirectResponse(response) || !response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Takoserver discovery endpoint is unavailable.",
        { reason: "runner_host_unavailable" },
      );
    }
    const payload = await readJsonSafe(response);
    if (!isRecord(payload) || typeof payload.baseUrl !== "string" || !payload.baseUrl.trim()) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Takoserver discovery payload is invalid.",
        { reason: "runner_host_unavailable" },
      );
    }
    const parsed = new URL(payload.baseUrl.trim());
    if (parsed.origin !== hostOrigin || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Takoserver discovery returned an unexpected API origin.",
        { reason: "runner_host_unavailable" },
      );
    }
    return parsed.toString().replace(/\/+$/u, "");
  }

  // A missing Container offering cannot be fixed by adding a card. Never
  // recover a failed admission check by choosing an unrelated allowance.
  async function prepareDestination(
    origin: string, token: string, savedAllowance: string | undefined, accountUrl: string, signal: AbortSignal,
  ) {
    const unavailable = () => new OpenTofuControllerError("failed_precondition",
      "The execution Host is not accepting this workload. Check the destination and try again.",
      { reason: "runner_host_unavailable" });
    try {
      const baseUrl = await discoverBaseUrl(origin, signal);
      async function read(path: string) {
        const response = await fetcher(baseUrl + path, {
          method: "GET", redirect: "manual", signal,
          headers: { accept: "application/json", authorization: `Bearer ${token}` },
        });
        if (isRedirectResponse(response) || response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          if (!isRedirectResponse(response) && response.status === 401) {
            throw new OpenTofuControllerError("failed_precondition",
              "Reconnect the execution Host before running.", { reason: "runner_connection_unverified" });
          }
          if (!isRedirectResponse(response) && response.status === 403) {
            throw new OpenTofuControllerError("failed_precondition",
              "This account cannot authorize the execution.", { reason: "runner_billing_permission_required" });
          }
          throw unavailable();
        }
        return readJsonSafe(response);
      }
      const containerOffering = extractContainerOffering(await read(
        `/offerings?form=${encodeURIComponent(TAKOFORM_CONTAINER_FORM_URL)}`,
      ));
      if (!containerOffering) throw unavailable();
      const billing = await read("/billing/status");
      if (!isRecord(billing) || typeof billing.paymentMethodReady !== "boolean" ||
          typeof billing.allowanceReady !== "boolean") throw unavailable();
      if (!billing.paymentMethodReady) {
        throw new OpenTofuControllerError("failed_precondition",
          `A payment method is required for this execution destination. Check ${accountUrl}/payment-method before retrying.`,
          { reason: "runner_payment_method_required" });
      }
      if (!billing.allowanceReady) throw paymentRequiredError(
        `Confirm the execution contract and spending limit at ${accountUrl} before retrying.`,
      );
      // Independent Hosts may omit the ID. Only accept one explicitly active
      // result in that case. Managed Hosts return the exact current grant.
      const allowanceId = billing.allowanceId === undefined && !runnerHost
        ? extractAllowanceId(await read("/allowances?status=active")) : billing.allowanceId;
      if (typeof allowanceId !== "string" || !IDENTIFIER_PATTERN.test(allowanceId)) throw unavailable();
      if (savedAllowance && savedAllowance !== allowanceId) {
        throw new OpenTofuControllerError("failed_precondition",
          "The approved allowance for the connection changed. Reconnect it before running.",
          { reason: "runner_connection_unverified" });
      }
      return { baseUrl, containerOffering, allowanceId };
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      if (error instanceof OpenTofuControllerError) throw error;
      throw unavailable();
    }
  }

  async function waitOperation(
    baseUrl: string,
    token: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<string> {
    for (;;) {
      const response = await fetcher(`${baseUrl}/operations/${encodeURIComponent(operationId)}`, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
      });
      if (isRedirectResponse(response) || !response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Takoserver runner operation poll failed (${response.status})`);
      }
      const payload = await readJsonSafe(response);
      if (!isRecord(payload) || typeof payload.status !== "string") {
        throw new Error("Takoserver runner operation payload is invalid");
      }
      if (payload.status === "succeeded") {
        const uid = typeof payload.resourceUid === "string" ? payload.resourceUid : "";
        if (!IDENTIFIER_PATTERN.test(uid)) {
          throw new Error("Takoserver runner operation did not return a resourceUid");
        }
        return uid;
      }
      if (payload.status === "failed") {
        const err = isRecord(payload.error) ? payload.error : undefined;
        const message = typeof err?.message === "string" ? err.message : "Container startup failed";
        throw new Error(`Takoserver runner container failed: ${message}`);
      }
      await sleep(pollIntervalMs, signal);
    }
  }

  async function readResource(
    baseUrl: string,
    token: string,
    uid: string,
    signal: AbortSignal,
  ): Promise<{ readonly generation: number; readonly url?: string } | null> {
    const response = await fetcher(`${baseUrl}/resources/${encodeURIComponent(uid)}`, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (isRedirectResponse(response) || !response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Takoserver runner resource read failed (${response.status})`);
    }
    const payload = await readJsonSafe(response);
    if (!isRecord(payload)) return null;
    const generation =
      typeof payload.generation === "number" &&
      Number.isSafeInteger(payload.generation) &&
      payload.generation >= 1
        ? payload.generation
        : 1;
    const output = isRecord(payload.output) ? payload.output : undefined;
    const url = typeof output?.url === "string" ? output.url : undefined;
    return { generation, ...(url ? { url } : {}) };
  }

  async function deleteResource(
    baseUrl: string,
    token: string,
    uid: string,
    knownGeneration: number | undefined,
    idempotencyKey: string,
    runId: string,
  ): Promise<void> {
    const signal = AbortSignal.timeout(cleanupTimeoutMs);
    let generation = knownGeneration;
    try {
      if (generation === undefined) {
        const current = await readResource(baseUrl, token, uid, signal);
        if (!current) return;
        generation = current.generation;
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await fetcher(`${baseUrl}/resources/${encodeURIComponent(uid)}`, {
          method: "DELETE",
          redirect: "manual",
          signal,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            "idempotency-key": attempt === 0 ? `del-${idempotencyKey}` : `del-${generation}-${idempotencyKey}`,
            "expected-generation": String(generation),
          },
        });
        if (response.status === 200 || response.status === 204 || response.status === 404) {
          await response.body?.cancel().catch(() => {});
          return;
        }
        if (response.status === 202) {
          const op = await readJsonSafe(response);
          if (isRecord(op) && typeof op.id === "string" && IDENTIFIER_PATTERN.test(op.id)) {
            await waitOperation(baseUrl, token, op.id, signal);
          }
          return;
        }
        await response.body?.cancel().catch(() => {});
        if ((response.status === 409 || response.status === 412) && attempt === 0) {
          const fresh = await readResource(baseUrl, token, uid, signal);
          if (!fresh) return;
          generation = fresh.generation;
          continue;
        }
        console.warn("Takoserver ephemeral runner cleanup incomplete", {
          runId,
          status: response.status,
        });
        return;
      }
    } catch {
      console.warn("Takoserver ephemeral runner cleanup error", { runId });
    }
  }

  async function waitHealthz(
    runnerUrl: string,
    callerSignal: AbortSignal | undefined,
    deadlineAt: number | undefined,
  ): Promise<void> {
    const remaining = deadlineAt !== undefined ? deadlineAt - now() : healthTimeoutMs;
    const budget = Math.max(1_000, Math.min(healthTimeoutMs, remaining));
    const endAt = now() + budget;
    for (;;) {
      if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("aborted");
      try {
        const res = await fetcher(`${runnerUrl}/healthz`, {
          method: "GET",
          redirect: "manual",
          signal: boundedSignal(callerSignal, Math.min(5_000, Math.max(1_000, endAt - now()))),
          headers: { accept: "application/json" },
        });
        await res.body?.cancel().catch(() => {});
        if (res.status === 200) return;
      } catch {
        // Retry until deadline for Fly edge DNS/TLS propagation.
      }
      if (now() >= endAt) {
        throw new Error("Takoserver runner container health check timed out");
      }
      await sleep(Math.min(pollIntervalMs, Math.max(50, endAt - now())), callerSignal);
    }
  }

  return {
    ...(reviewed ? {
      review: reviewed.review,
      reviewInitialInstallBudget: reviewed.reviewInitialInstallBudget,
      reviewPreparedInstall: reviewed.reviewPreparedInstall,
    } : {}),
    async provisionForWorkspace(
      input: TakoformEphemeralRunnerProvisionInput,
    ): Promise<TakoformEphemeralRunnerLease> {
      let workspaceId = input.workspaceId?.trim();
      if (!workspaceId && input.capsuleId) {
        workspaceId = (await options.store.getCapsule(input.capsuleId))?.workspaceId;
      }
      if (!workspaceId) {
        throw new OpenTofuControllerError("failed_precondition",
          "Select the workspace for this execution before running.", { reason: "runner_profile_unavailable" });
      }

      const isCompatibility = input.action === "compatibility_check" ||
        input.action === "compatibility_check_mirror_only";
      const approvedAccountId = input.action === "source_sync"
        ? await options.authorizeSourceSync?.(input.runId, workspaceId, input.runLease?.leaseToken)
        : isCompatibility
          ? await options.authorizeCompatibilityCheck?.(input.runId, workspaceId, input.runLease?.leaseToken)
          : input.capsuleId
            ? await options.authorizeCapsuleRun?.(input.capsuleId, workspaceId)
            : undefined;
      if (!approvedAccountId) {
        throw new OpenTofuControllerError(
          "failed_precondition", "Choose and confirm the execution destination in Runner settings before running.",
          { reason: "runner_profile_unavailable" },
        );
      }

      if (reviewed) return reviewed.provision(input, approvedAccountId);
      const connection = await selectConnection(approvedAccountId, workspaceId);

      const mintProvider = TAKOFORM_PROVIDER_SOURCE_SET.has(connection.providerSource)
        ? connection.providerSource
        : "registry.opentofu.org/takos-inc/edge";
      const minted = await options.vault.mint(workspaceId, [mintProvider], {
        connectionIds: [connection.id],
      });
      const { endpointEnv, tokenEnv, allowanceIdEnv } = takoformV1EnvNames();
      const rawEndpoint = minted.env[endpointEnv]?.trim();
      const token = minted.env[tokenEnv]?.trim();
      if (!rawEndpoint || !token) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Takoserver connection is missing endpoint or token credentials.",
          { reason: "runner_connection_unavailable" },
        );
      }
      const hostOrigin = normalizeTakoformHostOrigin(rawEndpoint, { allowWorkersDev });
      if (runnerHost && hostOrigin !== runnerHost.endpoint) {
        throw new OpenTofuControllerError(
          "failed_precondition", "The Runner connection points to another Host.",
          { reason: "runner_connection_host_mismatch" },
        );
      }
      const accountUrl = billingUrlFor(
        options.env.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN,
        hostOrigin,
      );

      const remainingCreate =
        input.deadlineAt !== undefined
          ? Math.min(createTimeoutMs, Math.max(5_000, input.deadlineAt - now()))
          : createTimeoutMs;
      const createSignal = boundedSignal(input.signal, remainingCreate);
      const savedAllowance = allowanceIdEnv ? minted.env[allowanceIdEnv]?.trim() : undefined;
      const { baseUrl, containerOffering, allowanceId } = await prepareDestination(
        hostOrigin, token, savedAllowance, accountUrl, createSignal,
      );

      // An operator destination must never spend through the public retail
      // Container offering, even if its private adapter was omitted.
      if (runnerHost) throw new OpenTofuControllerError("failed_precondition",
        "The reviewed execution Host is unavailable.", { reason: "runner_host_unavailable" });
      const runnerAuthToken = randomBearerToken();
      if (runnerAuthToken === token) {
        throw new Error("Generated runner auth token collided with host token");
      }
      const resourceName = await deterministicRunnerName(input.runId);
      const idempotencyKey = resourceName;

      const createRes = await fetcher(`${baseUrl}/resources`, {
        method: "POST",
        redirect: "manual",
        signal: createSignal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          name: resourceName,
          form: TAKOFORM_CONTAINER_FORM_URL,
          spec: {
            image: pinnedImage.imageRef,
            exposure: "public",
            port: 8080,
            cpu: 2,
            memoryMb: 2048,
            diskMb: 4096,
            shutdownGraceSeconds: 15,
            ephemeralInstance: false,
            scaling: { minInstances: 1, maxInstances: 1 },
            egress: "internet",
            healthCheck: {
              path: "/healthz",
              timeoutSeconds: 5,
              startupTimeoutSeconds: 120,
            },
            env: {
              PORT: "8080",
              TAKOSUMI_RUNNER_START_SERVER: "1",
              TAKOSUMI_RUNNER_FILE_BOUNDARY: "required",
              TAKOSUMI_OPENTOFU_RUNNER: "takoform-container",
            },
            requiredSecrets: [RUNNER_AUTH_SECRET_NAME],
          },
          privateInputs: {
            [RUNNER_AUTH_SECRET_NAME]: runnerAuthToken,
          },
          settlement: {
            offering: {
              id: containerOffering.id,
              revision: containerOffering.revision,
            },
            allowanceId,
          },
        }),
      });

      if (!isRedirectResponse(createRes) && createRes.status === 402) {
        const problem = await readJsonSafe(createRes);
        if (isRecord(problem) && (problem.code === "allowance_exhausted" ||
            problem.code === "monthly_spending_limit" || problem.code === "insufficient_allowance")) {
          throw new OpenTofuControllerError("failed_precondition", "The approved execution spending limit was reached.",
            { reason: "runner_spending_limit_reached" });
        }
        // The Host response may contain private identifiers or an untrusted URL.
        throw paymentRequiredError("Confirm the execution contract and spending limit before retrying.");
      }
      if (isRedirectResponse(createRes) || (createRes.status !== 200 && createRes.status !== 201 && createRes.status !== 202)) {
        await createRes.body?.cancel().catch(() => {});
        throw new Error(`Takoserver runner Container creation failed (${createRes.status})`);
      }

      const createPayload = await readJsonSafe(createRes);
      let resourceUid = "";
      let generation: number | undefined;
      if (createRes.status === 202) {
        if (!isRecord(createPayload) || typeof createPayload.id !== "string" || !IDENTIFIER_PATTERN.test(createPayload.id)) {
          throw new Error("Takoserver runner Container create returned malformed 202 operation");
        }
        resourceUid =
          typeof createPayload.resourceUid === "string" && IDENTIFIER_PATTERN.test(createPayload.resourceUid)
            ? createPayload.resourceUid
            : "";
        try {
          resourceUid = await waitOperation(baseUrl, token, createPayload.id, createSignal);
        } catch (error) {
          if (resourceUid) {
            await deleteResource(baseUrl, token, resourceUid, generation, idempotencyKey, input.runId);
          }
          throw error;
        }
      } else if (isRecord(createPayload)) {
        resourceUid =
          typeof createPayload.uid === "string"
            ? createPayload.uid
            : typeof createPayload.resourceUid === "string"
              ? createPayload.resourceUid
              : "";
        if (typeof createPayload.generation === "number" && Number.isSafeInteger(createPayload.generation) && createPayload.generation >= 1) {
          generation = createPayload.generation;
        }
      }
      if (!IDENTIFIER_PATTERN.test(resourceUid)) {
        throw new Error("Takoserver runner Container create did not return a valid resourceUid");
      }

      let cleaned = false;
      const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        await deleteResource(baseUrl, token, resourceUid, generation, idempotencyKey, input.runId);
      };

      try {
        const record = await readResource(baseUrl, token, resourceUid, createSignal);
        if (!record) {
          throw new Error("Takoserver runner Container disappeared after creation");
        }
        generation = record.generation;
        const runnerUrl = validateRunnerPublicUrl(record.url, allowWorkersDev);
        if (!runnerUrl) {
          throw new Error("Takoserver runner Container returned an invalid public URL");
        }
        await waitHealthz(runnerUrl, input.signal, input.deadlineAt);
        return {
          runnerUrl,
          runnerAuthToken,
          resourceUid,
          cleanup,
        };
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
  };
}
