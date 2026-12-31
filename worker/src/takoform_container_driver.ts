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
  normalizeTakoformHostOrigin,
  qualifyTakoformContainerConnection,
  TAKOFORM_CONTAINER_FORM_URL,
  validatePinnedOciImageRef,
  validateTakoformContainerConnection,
  validateTakoformRegistryAuthJson,
  type TakoformContainerFetch,
} from "../../providers/takoform/container-launch.ts";
import type { CloudflareWorkerEnv, RunnerHostComposition } from "./bindings.ts";
import {
  connectionContainerLauncher,
  type ContainerDriver,
  type ContainerReceipt,
} from "./connection_container_runner.ts";
import type { ContainerHostContext } from "./connection_run_relay.ts";
import type {
  D1LaunchControl,
  D1RunnerRegistration,
  proposeD1CustomerRunner,
} from "./d1_connection_runner.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import { executionEvidenceAuthorityFromEnv } from "./deploy_control_seam.ts";
import { runOwnerReceiptContext } from "./run_owner_receipts.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER } from "../../deploy/shared/runner-task-protocol.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import { STORED_RUN_LEASE_HEADER } from "./stored-service-owner-context.ts";

const PROFILE_ID_PATTERN = /^oci-[a-f0-9]{64}$/u;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
const TOKEN_CONTROL_CHAR_PATTERN = /[\u0000-\u0020\u007f]/u;
const ALLOWED_CPU_VALUES = new Set([0.25, 0.5, 1, 2, 4]);
const REGISTRY_AUTH_SECRET_NAME = "RUNNER_REGISTRY_AUTH";
const SAFE_RELAY_HEADERS = [
  "content-type",
  "x-takosumi-plan-digest",
  "x-takosumi-runner-budget-ms",
  "x-takosumi-private-run-files-sequence",
] as const;

const MAX_API_JSON_BYTES = 65_536;
const MAX_SECRET_BYTES = 32_768;
const DEFAULT_RUNNER_PORT = 8080;
const DEFAULT_RUNNER_CPU = 1 as const;
const DEFAULT_RUNNER_MEMORY_MB = 1024;
const DEFAULT_RUNNER_DISK_MB = 2048;
const DEFAULT_SHUTDOWN_GRACE_SECONDS = 30;
const DEFAULT_HEALTH_CHECK_TIMEOUT_SECONDS = 5;
const DEFAULT_STARTUP_TIMEOUT_SECONDS = 60;
const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;
const DEFAULT_RECONCILE_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 200;

export type TakoformContainerCpu = 0.25 | 0.5 | 1 | 2 | 4;
export type TakoformContainerEgress = "internet" | "allowlist";

export interface TakoformCustomerCredentials {
  readonly connection: ProviderConnection;
  /** Customer Takoform Host bearer token. Never sent into the guest container, relay, or logs. */
  readonly token: string;
  /** Distinct per-instance or customer relay bearer token; must never equal `token`. */
  readonly relayToken: string;
  /** Optional strict JSON (`{"username","password"}` or `{"bearer"}`) for private OCI registry pulls only. */
  readonly registryAuthJson?: string;
  /** Optional guest runtime secrets passed via `privateInputs` + `requiredSecrets` (never `token`). */
  readonly runtimeSecrets?: Readonly<Record<string, string>>;
}

export interface TakoformContainerResourceRecord {
  readonly uid: string;
  readonly containerId: string;
  readonly name: string;
  readonly generation: number;
  readonly phase: string;
  readonly imageRef: string;
  readonly imageDigest: string;
  readonly invocationDigest: string;
}

export interface TakoformContainerDriverOptions {
  /** Public HTTPS origin of the customer's Takoform v1 Host supporting `Container/2.0.0/`. */
  readonly hostOrigin: string;
  /** Explicit staging-only opt-in to allow `*.workers.dev` origins. Defaults to `false`. */
  readonly allowWorkersDev?: boolean;
  readonly profileId: string;
  /** Digest-pinned OCI image reference (`<registry>/<repo>@sha256:<64-hex>`) for `Dockerfile.readonly-mirror`. */
  readonly imageRef: string;
  /** Pinned `sha256:<64-hex>` matching `imageRef` and the reviewed `imagePolicy`. */
  readonly imageDigest: string;
  /** Customer-owned private relay HTTPS origin forwarding to the private Container resource. */
  readonly relayOrigin: string;
  readonly port?: number;
  readonly cpu?: TakoformContainerCpu;
  readonly memoryMb?: number;
  readonly diskMb?: number;
  readonly shutdownGraceSeconds?: number;
  readonly healthCheckTimeoutSeconds?: number;
  readonly startupTimeoutSeconds?: number;
  readonly ephemeralInstance?: boolean;
  readonly egress?: TakoformContainerEgress;
  readonly egressAllowlist?: readonly string[];
  /** Reviewed image catalog check executed before every launch. */
  readonly imagePolicy: NonNullable<ConnectionRunnerHost["imagePolicy"]>;
  readonly contextForRun: (runId: string) => Promise<ContainerHostContext>;
  readonly resolveCredentials: (
    invocation: ConnectionRunnerInvocation,
    control: D1LaunchControl,
  ) => Promise<TakoformCustomerCredentials>;
  /** Fetch seam for Takoform v1 Host API calls. */
  readonly hostFetch?: TakoformContainerFetch;
  /** Fetch seam for the private Container relay endpoint (never `env.RUNNER`). */
  readonly relayFetch?: { fetch(request: Request): Promise<Response> };
  readonly launchTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly reconcileTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface TakoformContainerDriver extends ContainerDriver {
  readonly hostOrigin: string;
  readonly profileId: string;
  readonly imageRef: string;
  readonly imageDigest: string;
  inspectResource(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<TakoformContainerResourceRecord | null>;
  retireResource(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly uid: string;
    readonly generation: number;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
}

/** Sanitized driver error: never carries Host tokens, relay tokens, secrets, or raw provider bodies. */
export class TakoformContainerDriverError extends Error {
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
    this.name = "TakoformContainerDriverError";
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

function assertBoundedInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new TakoformContainerDriverError("invalid_configuration", `Invalid ${label}`);
  }
  return resolved;
}

function validateRelayOrigin(origin: string, allowWorkersDev: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new TakoformContainerDriverError("invalid_configuration", "Invalid customer Container relay origin");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== origin ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "Customer Container relay origin must be exact https://",
    );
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
    host.endsWith(".home.arpa")
  ) {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "Customer Container relay origin must be a public HTTPS host",
    );
  }
  if (!allowWorkersDev && (host === "workers.dev" || host.endsWith(".workers.dev"))) {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "Customer Container relay origin cannot use workers.dev",
    );
  }
  try {
    assertHostNotBlocked(host, "Customer Container relay origin");
  } catch {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "Customer Container relay origin host is blocked",
    );
  }
  return origin;
}

const EGRESS_DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const RESERVED_EGRESS_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".test",
  ".invalid",
  ".example",
] as const;

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10
  [0x7f000000, 8], // 127.0.0.0/8
  [0xa9fe0000, 16], // 169.254.0.0/16
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0000000, 24], // 192.0.0.0/24
  [0xc0000200, 24], // 192.0.2.0/24
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xc6120000, 15], // 198.18.0.0/15
  [0xc6336400, 24], // 198.51.100.0/24
  [0xcb007100, 24], // 203.0.113.0/24
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved
];

function parseIpv4Literal(input: string): number | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function ipv4Mask(bits: number): number {
  return bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
}

function ipv4CidrOverlaps(baseA: number, bitsA: number, baseB: number, bitsB: number): boolean {
  const minBits = Math.min(bitsA, bitsB);
  const mask = ipv4Mask(minBits);
  return ((baseA & mask) >>> 0) === ((baseB & mask) >>> 0);
}

function formatIpv4(value: number): string {
  return `${(value >>> 24) & 0xff}.${(value >>> 16) & 0xff}.${(value >>> 8) & 0xff}.${value & 0xff}`;
}

function parseIpv6Literal(input: string): bigint | null {
  if (!input.includes(":") || input.includes("[") || input.includes("]")) return null;
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Literal(token);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/u.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };
  const left = parsePart(halves[0]!);
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const zeros = halves.length === 2 ? 8 - left.length - right.length : 0;
  const all = [...left, ...new Array<number>(zeros).fill(0), ...right];
  if (all.length !== 8) return null;
  let result = 0n;
  for (const group of all) {
    result = (result << 16n) | BigInt(group);
  }
  return result;
}

function ipv6Mask(bits: number): bigint {
  if (bits === 0) return 0n;
  const allOnes = (1n << 128n) - 1n;
  return (allOnes << BigInt(128 - bits)) & allOnes;
}

function ipv6CidrOverlaps(baseA: bigint, bitsA: number, baseB: bigint, bitsB: number): boolean {
  const mask = ipv6Mask(Math.min(bitsA, bitsB));
  return (baseA & mask) === (baseB & mask);
}

function formatIpv6(value: bigint): string {
  const groups: string[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(((value >> shift) & 0xffffn).toString(16));
  }
  return groups.join(":");
}

const IPV6_GLOBAL_UNICAST_BASE = 0x2000_0000_0000_0000_0000_0000_0000_0000n;
const IPV6_DOC_BASE = 0x2001_0db8_0000_0000_0000_0000_0000_0000n;

function canonicalizeEgressAllowlistEntry(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255 || /[\u0000-\u0020\u007f?#\\@*]/u.test(raw)) {
    return null;
  }
  if (raw.includes("/")) {
    const slash = raw.indexOf("/");
    if (raw.indexOf("/", slash + 1) !== -1) return null;
    const addr = raw.slice(0, slash);
    const prefixText = raw.slice(slash + 1);
    if (!/^[1-9][0-9]{0,2}$/u.test(prefixText)) return null;
    const bits = Number(prefixText);
    const v4 = parseIpv4Literal(addr);
    if (v4 !== null) {
      if (bits < 1 || bits > 32) return null;
      const base = (v4 & ipv4Mask(bits)) >>> 0;
      if (BLOCKED_IPV4_CIDRS.some(([b, bBits]) => ipv4CidrOverlaps(base, bits, b, bBits))) {
        return null;
      }
      return `${formatIpv4(base)}/${bits}`;
    }
    const v6 = parseIpv6Literal(addr);
    if (v6 !== null) {
      if (bits < 3 || bits > 128) return null;
      const base = v6 & ipv6Mask(bits);
      if (
        !ipv6CidrOverlaps(base, bits, IPV6_GLOBAL_UNICAST_BASE, 3) ||
        ipv6CidrOverlaps(base, bits, IPV6_DOC_BASE, 32)
      ) {
        return null;
      }
      return `${formatIpv6(base)}/${bits}`;
    }
    return null;
  }

  const v4 = parseIpv4Literal(raw);
  if (v4 !== null) {
    if (BLOCKED_IPV4_CIDRS.some(([b, bBits]) => ipv4CidrOverlaps(v4, 32, b, bBits))) {
      return null;
    }
    return formatIpv4(v4);
  }
  const v6 = parseIpv6Literal(raw);
  if (v6 !== null) {
    if (
      !ipv6CidrOverlaps(v6, 128, IPV6_GLOBAL_UNICAST_BASE, 3) ||
      ipv6CidrOverlaps(v6, 128, IPV6_DOC_BASE, 32)
    ) {
      return null;
    }
    return formatIpv6(v6);
  }

  if (raw !== raw.toLowerCase() || raw.includes(":") || raw.endsWith(".") || !raw.includes(".")) {
    return null;
  }
  const labels = raw.split(".");
  if (labels.length < 2 || !labels.every((label) => EGRESS_DNS_LABEL_PATTERN.test(label))) {
    return null;
  }
  if (raw === "localhost" || RESERVED_EGRESS_SUFFIXES.some((suffix) => raw.endsWith(suffix))) {
    return null;
  }
  try {
    assertHostNotBlocked(raw, "Container egressAllowlist entry");
  } catch {
    return null;
  }
  return raw;
}

export function normalizeTakoformEgressConfig(
  egress: unknown,
  egressAllowlist: unknown,
): {
  readonly egress: TakoformContainerEgress;
  readonly egressAllowlist?: readonly string[];
} {
  const resolvedEgress = egress ?? "internet";
  if (resolvedEgress !== "internet" && resolvedEgress !== "allowlist") {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "Container egress must be \"internet\" or \"allowlist\"",
    );
  }
  if (resolvedEgress === "internet") {
    if (egressAllowlist !== undefined) {
      throw new TakoformContainerDriverError(
        "invalid_configuration",
        "egressAllowlist is only allowed when egress is \"allowlist\"",
      );
    }
    return Object.freeze({ egress: "internet" });
  }
  if (!Array.isArray(egressAllowlist) || egressAllowlist.length < 1 || egressAllowlist.length > 64) {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "egressAllowlist must contain 1..64 public destinations when egress is \"allowlist\"",
    );
  }
  const seen = new Set<string>();
  const canonical: string[] = [];
  for (const item of egressAllowlist) {
    const entry = typeof item === "string" ? canonicalizeEgressAllowlistEntry(item) : null;
    if (!entry || seen.has(entry)) {
      throw new TakoformContainerDriverError(
        "invalid_configuration",
        "Invalid or duplicate Container egressAllowlist entry",
      );
    }
    seen.add(entry);
    canonical.push(entry);
  }
  canonical.sort();
  return Object.freeze({
    egress: "allowlist",
    egressAllowlist: Object.freeze(canonical),
  });
}

function deterministicResourceName(invocationDigest: string): string {
  return "tks-tf-" + invocationDigest.slice(7, 39);
}

function validRelayToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 4096 &&
    !TOKEN_CONTROL_CHAR_PATTERN.test(value)
  );
}

function reservedSecretPrefix(name: string): boolean {
  return name.startsWith("TAKOFORM_") || name.startsWith("CLOUDFLARE_");
}

function allowedRelayPath(
  url: URL,
  method: string,
  invocation: Pick<ConnectionRunnerInvocation, "runId" | "planRunId" | "phase">,
): boolean {
  if (url.search !== "" || url.hash !== "") return false;
  const path = url.pathname;
  if (method === "GET" && path === "/healthz") return true;
  const match = /^\/runs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/.*)?$/u.exec(path);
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
  if (method === "GET" && /^\/artifacts\/(tfplan|tfplan-json|tf-lockfile|tfstate)$/u.test(suffix)) {
    return true;
  }
  if ((invocation.phase === "apply" || invocation.phase === "destroy") && method === "PUT" &&
      suffix === "/provider-lockfile/restore") return true;
  if (
    method === "PUT" &&
    ["/source-archive/restore", "/artifacts/tfplan", "/artifacts/tfstate"].includes(suffix)
  ) {
    return true;
  }
  if (method === "POST" && suffix === "/plan-state-metadata" && invocation.phase !== "plan") {
    return true;
  }
  return false;
}

interface ParsedResourceRef {
  readonly uid: string;
  readonly generation: number;
}

interface InspectedResources {
  readonly valid: readonly TakoformContainerResourceRecord[];
  readonly mismatchedRefs: readonly ParsedResourceRef[];
  readonly hasAnyMismatch: boolean;
}

function extractResourceRef(candidate: unknown): ParsedResourceRef | null {
  if (!isRecord(candidate)) return null;
  const uid = candidate.uid;
  const generation = candidate.generation;
  if (
    typeof uid !== "string" ||
    !IDENTIFIER_PATTERN.test(uid) ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    return null;
  }
  return { uid, generation };
}

function matchesInvocationResource(
  candidate: unknown,
  expected: Readonly<{ name: string; invocationDigest: string }>,
): candidate is Record<string, unknown> {
  if (!isRecord(candidate)) return false;
  if (candidate.clientReference === expected.invocationDigest) return true;
  if (candidate.name === expected.name) return true;
  return false;
}

function parseVerifiedPrivateContainer(
  candidate: unknown,
  expected: Readonly<{
    name: string;
    imageRef: string;
    imageDigest: string;
    invocationDigest: string;
    egress: TakoformContainerEgress;
    egressAllowlist?: readonly string[];
    requireReady: boolean;
  }>,
): TakoformContainerResourceRecord | null {
  if (!isRecord(candidate)) return null;
  const ref = extractResourceRef(candidate);
  if (!ref) return null;
  if (
    candidate.form !== TAKOFORM_CONTAINER_FORM_URL ||
    candidate.name !== expected.name ||
    candidate.clientReference !== expected.invocationDigest ||
    typeof candidate.phase !== "string"
  ) {
    return null;
  }
  const spec = isRecord(candidate.spec) ? candidate.spec : undefined;
  const observed = isRecord(candidate.observed) ? candidate.observed : undefined;
  const output = isRecord(candidate.output) ? candidate.output : undefined;
  if (
    !spec ||
    spec.exposure !== "private" ||
    spec.image !== expected.imageRef ||
    spec.egress !== expected.egress
  ) {
    return null;
  }
  if (expected.egress === "allowlist") {
    if (
      !Array.isArray(spec.egressAllowlist) ||
      !expected.egressAllowlist ||
      spec.egressAllowlist.length !== expected.egressAllowlist.length ||
      spec.egressAllowlist.some((item, i) => item !== expected.egressAllowlist![i])
    ) {
      return null;
    }
  } else if (spec.egressAllowlist !== undefined) {
    return null;
  }
  // Edge Forms Container/2.0.0 [CNT-2]: private exposure MUST omit output.url.
  if (output?.url !== undefined) {
    return null;
  }
  if (
    observed?.exposure !== undefined &&
    observed.exposure !== "private"
  ) {
    return null;
  }
  if (
    observed?.activeImageDigest !== undefined &&
    observed.activeImageDigest !== expected.imageDigest
  ) {
    return null;
  }
  const containerId = output?.containerId;
  if (expected.requireReady) {
    if (
      candidate.phase !== "idle" ||
      observed?.exists !== true ||
      observed.ready !== true ||
      typeof containerId !== "string" ||
      !IDENTIFIER_PATTERN.test(containerId)
    ) {
      return null;
    }
  }
  return Object.freeze({
    uid: ref.uid,
    containerId:
      typeof containerId === "string" && IDENTIFIER_PATTERN.test(containerId)
        ? containerId
        : ref.uid,
    name: expected.name,
    generation: ref.generation,
    phase: candidate.phase,
    imageRef: expected.imageRef,
    imageDigest: expected.imageDigest,
    invocationDigest: expected.invocationDigest,
  });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<void>((resolve, reject) => {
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

/**
 * Customer-owned Edge Forms v2.0.0 `Container/2.0.0/` `ContainerDriver`.
 *
 * Security & billing boundaries:
 * - Launches Takosumi's OSS OCI Runner (`Dockerfile.readonly-mirror`) as one short-lived
 *   `Container/2.0.0/` Resource per Run on any compliant Takoform v1 Host.
 * - Enforces `computeProvider: "customer"` (refuses `"operator"`), `exposure: "private"`,
 *   `@sha256:` pinned image, `egress: "internet"`, `shutdownGraceSeconds`, and zero `env.RUNNER` dependency.
 * - Never injects the customer's Takoform Host bearer token into guest `env`, `privateInputs`,
 *   relay headers, or error messages.
 * - Reconciles uncertain creates via `clientReference` lookup and guarantees `DELETE` teardown
 *   on both completion and error.
 */
export function createTakoformContainerDriver(
  options: TakoformContainerDriverOptions,
): TakoformContainerDriver {
  const allowWorkersDev = options.allowWorkersDev === true;
  let hostOrigin: string;
  try {
    hostOrigin = normalizeTakoformHostOrigin(options.hostOrigin, { allowWorkersDev });
  } catch {
    throw new TakoformContainerDriverError("invalid_configuration", "Invalid Takoform Host origin");
  }
  if (!PROFILE_ID_PATTERN.test(options.profileId)) {
    throw new TakoformContainerDriverError("invalid_configuration", "Invalid Runner profileId");
  }
  if (!DIGEST_PATTERN.test(options.imageDigest)) {
    throw new TakoformContainerDriverError("invalid_configuration", "Invalid Runner imageDigest");
  }
  let pinnedImage: { readonly imageRef: string; readonly digest: `sha256:${string}` };
  try {
    pinnedImage = validatePinnedOciImageRef(options.imageRef, options.imageDigest);
  } catch {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "Container imageRef must be a valid @sha256 pinned OCI reference matching imageDigest",
    );
  }
  const relayOrigin = validateRelayOrigin(options.relayOrigin, allowWorkersDev);
  const port = assertBoundedInt(options.port, DEFAULT_RUNNER_PORT, 1, 65_535, "port");
  const cpu = options.cpu ?? DEFAULT_RUNNER_CPU;
  if (!ALLOWED_CPU_VALUES.has(cpu)) {
    throw new TakoformContainerDriverError("invalid_configuration", "Invalid cpu");
  }
  const memoryMb = assertBoundedInt(options.memoryMb, DEFAULT_RUNNER_MEMORY_MB, 128, 16_384, "memoryMb");
  const diskMb = assertBoundedInt(options.diskMb, DEFAULT_RUNNER_DISK_MB, 256, 20_480, "diskMb");
  const shutdownGraceSeconds = assertBoundedInt(
    options.shutdownGraceSeconds,
    DEFAULT_SHUTDOWN_GRACE_SECONDS,
    5,
    900,
    "shutdownGraceSeconds",
  );
  const healthCheckTimeoutSeconds = assertBoundedInt(
    options.healthCheckTimeoutSeconds,
    DEFAULT_HEALTH_CHECK_TIMEOUT_SECONDS,
    1,
    30,
    "healthCheckTimeoutSeconds",
  );
  const startupTimeoutSeconds = assertBoundedInt(
    options.startupTimeoutSeconds,
    DEFAULT_STARTUP_TIMEOUT_SECONDS,
    5,
    300,
    "startupTimeoutSeconds",
  );
  if (options.ephemeralInstance !== undefined && options.ephemeralInstance !== false) {
    throw new TakoformContainerDriverError(
      "invalid_configuration",
      "ephemeralInstance must be false or omitted for multi-request OpenTofu Container runs (Container/2.0.0 [CNT-6] requires minInstances=0 for ephemeralInstance=true)",
    );
  }
  const egressConfig = normalizeTakoformEgressConfig(options.egress, options.egressAllowlist);
  if (!options.imagePolicy || typeof options.imagePolicy.verify !== "function") {
    throw new TakoformContainerDriverError("invalid_configuration", "Reviewed imagePolicy is required");
  }
  if (typeof options.contextForRun !== "function" || typeof options.resolveCredentials !== "function") {
    throw new TakoformContainerDriverError("invalid_configuration", "Missing container driver hooks");
  }

  const launchTimeoutMs = assertBoundedInt(
    options.launchTimeoutMs,
    DEFAULT_LAUNCH_TIMEOUT_MS,
    1_000,
    300_000,
    "launchTimeoutMs",
  );
  const cleanupTimeoutMs = assertBoundedInt(
    options.cleanupTimeoutMs,
    DEFAULT_CLEANUP_TIMEOUT_MS,
    1_000,
    120_000,
    "cleanupTimeoutMs",
  );
  const reconcileTimeoutMs = assertBoundedInt(
    options.reconcileTimeoutMs,
    DEFAULT_RECONCILE_TIMEOUT_MS,
    1_000,
    60_000,
    "reconcileTimeoutMs",
  );
  const pollIntervalMs = assertBoundedInt(
    options.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
    1,
    10_000,
    "pollIntervalMs",
  );
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const hostFetch: TakoformContainerFetch =
    options.hostFetch ?? ((req, init) => globalThis.fetch(req, init));
  const relayClient = options.relayFetch ?? {
    fetch(request: Request): Promise<Response> {
      return globalThis.fetch(request);
    },
  };

  async function readJsonPayload(response: Response, signal: AbortSignal): Promise<unknown> {
    if (!isJsonContentType(response.headers.get("content-type"))) {
      await response.body?.cancel().catch(() => {});
      throw new TakoformContainerDriverError("launch_unconfirmed", "Malformed Takoform Host JSON response");
    }
    try {
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await readBoundedResponseBytes(response, "runner_response", MAX_API_JSON_BYTES, signal),
        ),
      );
    } catch {
      throw new TakoformContainerDriverError("launch_unconfirmed", "Malformed Takoform Host JSON response");
    }
  }

  async function readResourceByUid(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly uid: string;
    readonly signal: AbortSignal;
  }): Promise<Record<string, unknown> | null> {
    let response: Response;
    try {
      response = await hostFetch(`${input.baseUrl}/resources/${encodeURIComponent(input.uid)}`, {
        method: "GET",
        redirect: "manual",
        signal: input.signal,
        headers: {
          authorization: `Bearer ${input.token}`,
          accept: "application/json",
        },
      });
    } catch {
      throw new TakoformContainerDriverError("launch_unconfirmed", "Unable to read Takoform Container resource");
    }
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      throw new TakoformContainerDriverError("launch_unconfirmed", "Unexpected redirect from Takoform Host");
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new TakoformContainerDriverError("launch_unconfirmed", "Unable to read Takoform Container resource");
    }
    const payload = await readJsonPayload(response, input.signal);
    if (!isRecord(payload)) {
      throw new TakoformContainerDriverError("launch_unconfirmed", "Malformed Takoform Container resource payload");
    }
    return payload;
  }

  async function inspectMatchingResources(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<InspectedResources> {
    if (!DIGEST_PATTERN.test(input.invocationDigest)) {
      return { valid: [], mismatchedRefs: [], hasAnyMismatch: false };
    }
    const name = deterministicResourceName(input.invocationDigest);
    const timeout = AbortSignal.timeout(reconcileTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const url =
      `${input.baseUrl}/resources?clientReference=${encodeURIComponent(input.invocationDigest)}` +
      `&form=${encodeURIComponent(TAKOFORM_CONTAINER_FORM_URL)}`;
    let response: Response;
    try {
      response = await hostFetch(url, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          authorization: `Bearer ${input.token}`,
          accept: "application/json",
        },
      });
    } catch {
      throw new TakoformContainerDriverError(
        "launch_unconfirmed",
        "Unable to inspect Takoform Container resources",
      );
    }
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      throw new TakoformContainerDriverError("launch_unconfirmed", "Unexpected redirect from Takoform Host");
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { valid: [], mismatchedRefs: [], hasAnyMismatch: false };
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new TakoformContainerDriverError(
        "launch_unconfirmed",
        "Unable to inspect Takoform Container resources",
      );
    }
    const payload = await readJsonPayload(response, signal);
    if (!isRecord(payload) || !Array.isArray(payload.items)) {
      throw new TakoformContainerDriverError("launch_unconfirmed", "Malformed Takoform Container list payload");
    }
    const expected = {
      name,
      imageRef: pinnedImage.imageRef,
      imageDigest: pinnedImage.digest,
      invocationDigest: input.invocationDigest,
      egress: egressConfig.egress,
      egressAllowlist: egressConfig.egressAllowlist,
      requireReady: false,
    };
    const valid: TakoformContainerResourceRecord[] = [];
    const mismatchedRefs: ParsedResourceRef[] = [];
    let hasAnyMismatch = false;
    for (const item of payload.items) {
      if (!matchesInvocationResource(item, expected)) continue;
      const parsed = parseVerifiedPrivateContainer(item, expected);
      if (parsed) {
        valid.push(parsed);
      } else {
        hasAnyMismatch = true;
        const ref = extractResourceRef(item);
        if (ref) mismatchedRefs.push(ref);
      }
    }
    return { valid, mismatchedRefs, hasAnyMismatch };
  }

  async function inspectResource(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<TakoformContainerResourceRecord | null> {
    const inspected = await inspectMatchingResources(input);
    if (inspected.hasAnyMismatch) {
      throw new TakoformContainerDriverError(
        "image_untrusted",
        "Customer Takoform Container resource identity, exposure, or image digest mismatch",
      );
    }
    if (inspected.valid.length > 1) {
      throw new TakoformContainerDriverError(
        "duplicate_instance",
        "Multiple customer Takoform Container resources matched one invocation",
      );
    }
    return inspected.valid[0] ?? null;
  }

  async function waitOperationTerminal(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly operationId: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly status: "succeeded" | "failed"; readonly resourceUid: string }> {
    for (;;) {
      input.signal.throwIfAborted();
      let response: Response;
      try {
        response = await hostFetch(
          `${input.baseUrl}/operations/${encodeURIComponent(input.operationId)}`,
          {
            method: "GET",
            redirect: "manual",
            signal: input.signal,
            headers: {
              authorization: `Bearer ${input.token}`,
              accept: "application/json",
            },
          },
        );
      } catch {
        throw new TakoformContainerDriverError("launch_unconfirmed", "Unable to poll Takoform Operation");
      }
      if (isRedirectResponse(response) || response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        throw new TakoformContainerDriverError("launch_unconfirmed", "Unexpected Takoform Operation poll status");
      }
      const payload = await readJsonPayload(response, input.signal);
      if (
        !isRecord(payload) ||
        payload.id !== input.operationId ||
        typeof payload.resourceUid !== "string" ||
        !IDENTIFIER_PATTERN.test(payload.resourceUid) ||
        (payload.status !== "pending" && payload.status !== "succeeded" && payload.status !== "failed")
      ) {
        throw new TakoformContainerDriverError("launch_unconfirmed", "Malformed Takoform Operation payload");
      }
      if (payload.status === "succeeded" || payload.status === "failed") {
        return { status: payload.status, resourceUid: payload.resourceUid };
      }
      await sleep(pollIntervalMs, input.signal);
    }
  }

  async function retireResource(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly uid: string;
    readonly generation: number;
    readonly invocationDigest: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean> {
    if (
      !IDENTIFIER_PATTERN.test(input.uid) ||
      !Number.isSafeInteger(input.generation) ||
      input.generation < 1 ||
      !DIGEST_PATTERN.test(input.invocationDigest)
    ) {
      return false;
    }
    const signal = input.signal ?? AbortSignal.timeout(cleanupTimeoutMs);
    let generation = input.generation;
    const digestHex = input.invocationDigest.slice(7);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const idempotencyKey =
          attempt === 0 ? `delete:${digestHex}` : `delete:${generation}:${digestHex}`;
        const response = await hostFetch(
          `${input.baseUrl}/resources/${encodeURIComponent(input.uid)}`,
          {
            method: "DELETE",
            redirect: "manual",
            signal,
            headers: {
              authorization: `Bearer ${input.token}`,
              accept: "application/json",
              "idempotency-key": idempotencyKey,
              "expected-generation": String(generation),
            },
          },
        );
        if (isRedirectResponse(response)) {
          await response.body?.cancel().catch(() => {});
          return false;
        }
        if (response.status === 200 || response.status === 204 || response.status === 404) {
          await response.body?.cancel().catch(() => {});
          return true;
        }
        if (response.status === 202) {
          const op = await readJsonPayload(response, signal).catch(() => undefined);
          if (isRecord(op) && typeof op.id === "string" && IDENTIFIER_PATTERN.test(op.id)) {
            const done = await waitOperationTerminal({
              baseUrl: input.baseUrl,
              token: input.token,
              operationId: op.id,
              signal,
            }).catch(() => undefined);
            return done?.status === "succeeded";
          }
          return false;
        }
        await response.body?.cancel().catch(() => {});
        // Generation may have advanced between create and delete; re-read once and retry.
        if ((response.status === 409 || response.status === 412) && attempt === 0) {
          const fresh = await readResourceByUid({
            baseUrl: input.baseUrl,
            token: input.token,
            uid: input.uid,
            signal,
          }).catch(() => undefined);
          if (fresh === null) return true;
          const freshRef = extractResourceRef(fresh);
          if (freshRef && freshRef.generation !== generation) {
            generation = freshRef.generation;
            continue;
          }
        }
        return false;
      } catch {
        return false;
      }
    }
    return false;
  }

  async function retireAllMatchingResources(input: {
    readonly baseUrl: string;
    readonly token: string;
    readonly invocationDigest: string;
    readonly runId: string;
    readonly known?: ParsedResourceRef;
  }): Promise<void> {
    const refs = new Map<string, number>();
    if (input.known) refs.set(input.known.uid, input.known.generation);
    let inspectFailed = false;
    let unretirableMismatch = false;
    try {
      const inspected = await inspectMatchingResources({
        baseUrl: input.baseUrl,
        token: input.token,
        invocationDigest: input.invocationDigest,
      });
      for (const record of inspected.valid) refs.set(record.uid, record.generation);
      for (const ref of inspected.mismatchedRefs) refs.set(ref.uid, ref.generation);
      if (inspected.hasAnyMismatch && inspected.mismatchedRefs.length === 0 && refs.size === 0) {
        unretirableMismatch = true;
      }
    } catch {
      inspectFailed = true;
    }
    let retirementPending = inspectFailed || unretirableMismatch;
    for (const [uid, generation] of refs) {
      const retired = await retireResource({
        baseUrl: input.baseUrl,
        token: input.token,
        uid,
        generation,
        invocationDigest: input.invocationDigest,
      });
      if (!retired) retirementPending = true;
    }
    if (retirementPending) {
      console.warn("Customer Takoform Container retirement pending", {
        runId: input.runId,
      });
    }
  }

  function buildContainerCreatePayload(input: {
    readonly name: string;
    readonly invocationDigest: string;
    readonly invocation: ConnectionRunnerInvocation;
    readonly credentials: TakoformCustomerCredentials;
  }): Record<string, unknown> {
    const env: Record<string, string> = {
      TAKOSUMI_RUN_ID: input.invocation.runId,
      TAKOSUMI_PROFILE_ID: options.profileId,
      TAKOSUMI_INVOCATION_DIGEST: input.invocationDigest,
    };
    const privateInputs: Record<string, string> = {};
    const requiredSecrets: string[] = [];

    if (input.credentials.registryAuthJson !== undefined) {
      if (
        !validateTakoformRegistryAuthJson(input.credentials.registryAuthJson) ||
        input.credentials.registryAuthJson.includes(input.credentials.token)
      ) {
        throw new TakoformContainerDriverError(
          "invalid_configuration",
          "Invalid Container registryAuthJson payload",
        );
      }
      privateInputs[REGISTRY_AUTH_SECRET_NAME] = input.credentials.registryAuthJson;
    }

    if (input.credentials.runtimeSecrets !== undefined) {
      for (const [secretName, secretValue] of Object.entries(input.credentials.runtimeSecrets)) {
        if (
          !SECRET_NAME_PATTERN.test(secretName) ||
          reservedSecretPrefix(secretName) ||
          Object.hasOwn(env, secretName) ||
          secretName === REGISTRY_AUTH_SECRET_NAME ||
          typeof secretValue !== "string" ||
          new TextEncoder().encode(secretValue).byteLength > MAX_SECRET_BYTES ||
          secretValue.includes(input.credentials.token)
        ) {
          throw new TakoformContainerDriverError(
            "invalid_configuration",
            "Invalid Container runtime secret configuration",
          );
        }
        requiredSecrets.push(secretName);
        privateInputs[secretName] = secretValue;
      }
      requiredSecrets.sort();
    }

    const spec: Record<string, unknown> = {
      image: pinnedImage.imageRef,
      exposure: "private",
      port,
      cpu,
      memoryMb,
      diskMb,
      shutdownGraceSeconds,
      ephemeralInstance: false,
      healthCheck: {
        path: "/healthz",
        timeoutSeconds: healthCheckTimeoutSeconds,
        startupTimeoutSeconds,
      },
      scaling: {
        minInstances: 1,
        maxInstances: 1,
      },
      egress: egressConfig.egress,
      ...(egressConfig.egressAllowlist ? { egressAllowlist: [...egressConfig.egressAllowlist] } : {}),
      env,
      ...(requiredSecrets.length > 0 ? { requiredSecrets } : {}),
      ...(input.credentials.registryAuthJson !== undefined
        ? { registryAuthSecret: REGISTRY_AUTH_SECRET_NAME }
        : {}),
    };

    return {
      form: TAKOFORM_CONTAINER_FORM_URL,
      name: input.name,
      clientReference: input.invocationDigest,
      spec,
      ...(Object.keys(privateInputs).length > 0 ? { privateInputs } : {}),
    };
  }

  return Object.freeze({
    hostOrigin,
    profileId: options.profileId,
    imageRef: pinnedImage.imageRef,
    imageDigest: pinnedImage.digest,
    inspectResource,
    retireResource,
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
      // 1. Enforce customer-owned compute and exact pin match (zero env.RUNNER dependency).
      if (invocation.computeProvider !== undefined && invocation.computeProvider !== "customer") {
        throw new TakoformContainerDriverError(
          "customer_compute_required",
          "Customer Takoform Container driver refuses non-customer compute invocations",
        );
      }
      if (
        invocation.profileId !== options.profileId ||
        invocation.imageDigest !== pinnedImage.digest ||
        !IDENTIFIER_PATTERN.test(invocation.runId) ||
        !IDENTIFIER_PATTERN.test(invocation.planRunId) ||
        (["plan", "source_sync", "compatibility_check"].includes(invocation.phase)) !==
          (invocation.planRunId === invocation.runId) ||
        !control.runLease?.leaseToken ||
        control.runLease.runId !== invocation.runId
      ) {
        throw new TakoformContainerDriverError(
          "invalid_configuration",
          "Invocation does not match pinned Takoform Container Runner profile",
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
        throw new TakoformContainerDriverError("approval_invalid", "Valid execution and spend approval is required");
      }
      const expiresAt = Math.floor(
        Math.min(approval.expiresAt, control.approvalExpiresAt, control.deadlineAt ?? Infinity, stamp + 900_000),
      );
      if (expiresAt <= stamp) {
        throw new TakoformContainerDriverError("deadline_exceeded", "Runner launch deadline already elapsed");
      }
      control.signal?.throwIfAborted();

      // 2. Re-verify reviewed image policy before any external network call.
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
        imageReview?.imageDigest !== pinnedImage.digest ||
        imageReview.trusted !== true ||
        imageReview.compatible !== true
      ) {
        throw new TakoformContainerDriverError("image_untrusted", "Runner container image failed review policy");
      }

      // 3. Resolve and live-qualify the customer's Takoform Host connection + Container/2.0.0/ support.
      let credentials: TakoformCustomerCredentials;
      try {
        credentials = await options.resolveCredentials(invocation, control);
      } catch {
        throw new TakoformContainerDriverError(
          "connection_not_qualified",
          "Unable to resolve customer Takoform credentials",
        );
      }
      if (
        !credentials?.connection ||
        credentials.connection.id !== invocation.connectionId ||
        credentials.connection.ownerAccountId !== invocation.ownerAccountId
      ) {
        throw new TakoformContainerDriverError(
          "connection_not_qualified",
          "Resolved Takoform connection does not match invocation owner or connectionId",
        );
      }
      if (!validRelayToken(credentials.relayToken) || credentials.relayToken.includes(credentials.token)) {
        throw new TakoformContainerDriverError(
          "invalid_configuration",
          "Customer Takoform Container requires a distinct relay token",
        );
      }

      const launchBudgetMs = Math.min(launchTimeoutMs, Math.floor(expiresAt - now()));
      if (launchBudgetMs <= 0) {
        throw new TakoformContainerDriverError("deadline_exceeded", "Runner launch deadline elapsed");
      }
      const launchTimeout = AbortSignal.timeout(launchBudgetMs);
      const launchSignal = control.signal
        ? AbortSignal.any([control.signal, launchTimeout])
        : launchTimeout;

      const qualification = await qualifyTakoformContainerConnection({
        connection: credentials.connection,
        token: credentials.token,
        expectedHostOrigin: hostOrigin,
        allowWorkersDev,
        fetch: hostFetch,
        signal: launchSignal,
        now,
      });
      if (!qualification.ok) {
        throw new TakoformContainerDriverError(
          "connection_not_qualified",
          `Customer Takoform connection cannot launch Container/2.0.0 (${qualification.reason})`,
        );
      }
      const baseUrl = qualification.baseUrl;

      await control.checkClaim();
      launchSignal.throwIfAborted();

      // 4. Deterministic resource identity + pre-launch check prevents duplicate launches.
      const invocationDigest = await stableJsonDigest(invocation);
      const resourceName = deterministicResourceName(invocationDigest);
      const existing = await inspectMatchingResources({
        baseUrl,
        token: credentials.token,
        invocationDigest,
        signal: launchSignal,
      });
      if (existing.hasAnyMismatch) {
        throw new TakoformContainerDriverError(
          "image_untrusted",
          "Mismatched customer Takoform Container resource already exists for this invocation",
        );
      }
      if (existing.valid.length > 0) {
        throw new TakoformContainerDriverError(
          "duplicate_instance",
          "Customer Takoform Container resource already exists for this invocation",
        );
      }

      // 5. Create one private, digest-pinned Container/2.0.0/ resource (sync 200/201 or async 202).
      const createPayload = buildContainerCreatePayload({
        name: resourceName,
        invocationDigest,
        invocation,
        credentials,
      });
      let createdRecord: TakoformContainerResourceRecord;
      let knownRef: ParsedResourceRef | undefined;
      try {
        const created = await hostFetch(`${baseUrl}/resources`, {
          method: "POST",
          redirect: "manual",
          signal: launchSignal,
          headers: {
            authorization: `Bearer ${credentials.token}`,
            "content-type": "application/json",
            accept: "application/json",
            "idempotency-key": `create:${invocationDigest.slice(7)}`,
          },
          body: JSON.stringify(createPayload),
        });
        if (
          isRedirectResponse(created) ||
          (created.status !== 200 && created.status !== 201 && created.status !== 202)
        ) {
          const status = created.status;
          await created.body?.cancel().catch(() => {});
          if (status === 408 || status >= 500 || isRedirectResponse(created)) {
            throw new TakoformContainerDriverError(
              "launch_unconfirmed",
              "Takoform Container launch returned unconfirmed status",
            );
          }
          throw new TakoformContainerDriverError("launch_failed", "Takoform Container launch was refused");
        }
        const rawPayload = await readJsonPayload(created, launchSignal);
        let rawResource: unknown = rawPayload;
        if (created.status === 202) {
          if (
            !isRecord(rawPayload) ||
            typeof rawPayload.id !== "string" ||
            !IDENTIFIER_PATTERN.test(rawPayload.id) ||
            typeof rawPayload.resourceUid !== "string" ||
            !IDENTIFIER_PATTERN.test(rawPayload.resourceUid)
          ) {
            throw new TakoformContainerDriverError(
              "launch_unconfirmed",
              "Malformed Takoform Container async Operation response",
            );
          }
          if (
            typeof rawPayload.generation === "number" &&
            Number.isSafeInteger(rawPayload.generation) &&
            rawPayload.generation >= 1
          ) {
            knownRef = { uid: rawPayload.resourceUid, generation: rawPayload.generation };
          }
          const terminal =
            rawPayload.status === "succeeded" || rawPayload.status === "failed"
              ? { status: rawPayload.status, resourceUid: rawPayload.resourceUid }
              : await waitOperationTerminal({
                  baseUrl,
                  token: credentials.token,
                  operationId: rawPayload.id,
                  signal: launchSignal,
                });
          if (terminal.status !== "succeeded") {
            await retireAllMatchingResources({
              baseUrl,
              token: credentials.token,
              invocationDigest,
              runId: invocation.runId,
              known: knownRef,
            });
            throw new TakoformContainerDriverError("launch_failed", "Takoform Container create operation failed");
          }
          rawResource = await readResourceByUid({
            baseUrl,
            token: credentials.token,
            uid: terminal.resourceUid,
            signal: launchSignal,
          });
        }
        const extractedRef = extractResourceRef(rawResource);
        if (extractedRef) knownRef = extractedRef;
        const parsed = parseVerifiedPrivateContainer(rawResource, {
          name: resourceName,
          imageRef: pinnedImage.imageRef,
          imageDigest: pinnedImage.digest,
          invocationDigest,
          egress: egressConfig.egress,
          egressAllowlist: egressConfig.egressAllowlist,
          requireReady: true,
        });
        if (!parsed) {
          await retireAllMatchingResources({
            baseUrl,
            token: credentials.token,
            invocationDigest,
            runId: invocation.runId,
            known: knownRef,
          });
          throw new TakoformContainerDriverError(
            "image_untrusted",
            "Customer Takoform Container resource identity, exposure, readiness, or image digest mismatch",
          );
        }
        createdRecord = parsed;
      } catch (error) {
        if (error instanceof TakoformContainerDriverError && error.code !== "launch_unconfirmed") {
          throw error;
        }
        // Uncertain create (network error, timeout, 408/5xx, malformed JSON):
        // reconcile via clientReference lookup and delete every matching container.
        await retireAllMatchingResources({
          baseUrl,
          token: credentials.token,
          invocationDigest,
          runId: invocation.runId,
          known: knownRef,
        });
        throw new TakoformContainerDriverError(
          "launch_unconfirmed",
          "Customer Takoform Container launch response was lost",
        );
      }

      // 6. Relay single-run OpenTofu traffic and guarantee Container/2.0.0/ teardown on finish or error.
      let submitted = false;
      let providerLockRestoreAttempted = false;
      try {
        await control.checkClaim();
        const receipt: ContainerReceipt = Object.freeze({
          runId: invocation.runId,
          profileId: options.profileId,
          imageDigest: pinnedImage.digest,
          isolation: "single-run",
        });
        const boundResource = createdRecord;
        const boundRelayToken = credentials.relayToken;
        return await use(receipt, {
          async fetch(request: Request): Promise<Response> {
            const parsedUrl = new URL(request.url);
            const path = parsedUrl.pathname;
            if (
              !allowedRelayPath(parsedUrl, request.method, invocation) ||
              request.headers.has(STORED_RUN_LEASE_HEADER)
            ) {
              throw new TakoformContainerDriverError("relay_unavailable", "Disallowed Container relay request");
            }
            if (request.method !== "GET" && now() >= expiresAt) {
              throw new TakoformContainerDriverError("deadline_exceeded", "Runner container lease expired");
            }
            if (request.signal?.aborted) {
              throw new TakoformContainerDriverError(
                "relay_unavailable",
                "Customer Takoform Container relay request aborted",
              );
            }
            const isRunSubmit = request.method === "POST" && /^\/runs\/[^/]+$/u.test(path);
            if (isRunSubmit && submitted) {
              throw new TakoformContainerDriverError("relay_unavailable", "Duplicate run submission refused");
            }
            if (request.method === "PUT" && path.endsWith("/provider-lockfile/restore") &&
              ((invocation.phase !== "apply" && invocation.phase !== "destroy") || submitted || providerLockRestoreAttempted ||
                request.headers.has(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER))) {
              throw new TakoformContainerDriverError("relay_unavailable", "Provider lock restore is not an admitted preparation");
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
                throw new TakoformContainerDriverError("relay_unavailable", "Provider lock restore marker is invalid");
              }
              headers.set(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER, lockDigest);
            }
            // Only the distinct relay bearer crosses to the private relay;
            // the customer's Takoform Host token never leaves the controller.
            headers.set("authorization", `Bearer ${boundRelayToken}`);
            headers.set("x-takosumi-resource-uid", boundResource.uid);
            headers.set("x-takosumi-container-id", boundResource.containerId);
            headers.set("x-takosumi-invocation-digest", invocationDigest);
            const outgoing = new Request(
              `${relayOrigin}/v1/containers/${encodeURIComponent(boundResource.containerId)}${path}`,
              {
                method: request.method,
                headers,
                redirect: "manual",
                signal: request.signal,
                body: request.body,
                duplex: "half",
              } as RequestInit,
            );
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
              throw new TakoformContainerDriverError(
                "relay_unavailable",
                "Customer Takoform Container relay request failed",
              );
            }
            if (isRedirectResponse(response)) {
              await response.body?.cancel().catch(() => {});
              throw new TakoformContainerDriverError(
                "relay_unavailable",
                "Unexpected redirect from customer Container relay",
              );
            }
            return response;
          },
        });
      } finally {
        // Container/2.0.0/ is ephemeral compute ([CNT-6]): always delete on finish or error
        // so short-lived run containers are never leaked on the customer's Takoform Host.
        const retired = await retireResource({
          baseUrl,
          token: credentials.token,
          uid: createdRecord.uid,
          generation: createdRecord.generation,
          invocationDigest,
        });
        if (!retired) {
          console.warn("Customer Takoform Container retirement pending", {
            runId: invocation.runId,
          });
        }
      }
    },
  });
}

/**
 * Binds an Edge v2 `TakoformContainerDriver` into `connectionContainerLauncher`
 * (using the container-free `connection_run_relay.ts` with zero `env.RUNNER` dependency).
 */
export function takoformCustomerContainerLauncher(
  env: CloudflareWorkerEnv,
  options: TakoformContainerDriverOptions & {
    readonly verifyEnrollment?: () => Promise<boolean>;
  },
): {
  readonly driver: TakoformContainerDriver;
  readonly withIsolatedRunner: D1RunnerRegistration["host"]["withIsolatedRunner"];
  readonly launchVerifier?: NonNullable<D1RunnerRegistration["host"]["launchVerifier"]>;
} {
  const driver = createTakoformContainerDriver(options);
  const withIsolatedRunner = connectionContainerLauncher(env, driver);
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

export interface TakoformCustomerRunnerRegistration {
  readonly approved: ApprovedCustomerTarget;
  readonly profile: Omit<D1RunnerRegistration["profile"], "executionEvidenceAuthority">;
  readonly takoform: Omit<
    TakoformContainerDriverOptions,
    "profileId" | "imageDigest" | "imagePolicy" | "contextForRun"
  > & {
    readonly verifyEnrollment?: () => Promise<boolean>;
  };
  readonly imagePolicy: NonNullable<D1RunnerRegistration["host"]["imagePolicy"]>;
  readonly canRunInWorkspace: D1RunnerRegistration["host"]["canRunInWorkspace"];
  readonly authorize: D1RunnerRegistration["host"]["authorize"];
}

/**
 * `RunnerHostComposition` builder mirroring `cloudflareCustomerRunnerComposition`
 * for customer Takoform Edge v2 `Container/2.0.0/` runners.
 */
export function takoformCustomerRunnerComposition(
  env: CloudflareWorkerEnv,
  registrations: readonly TakoformCustomerRunnerRegistration[],
  storage?: ContainerHostContext["storage"],
): RunnerHostComposition {
  const release = executionEvidenceAuthorityFromEnv(env);
  if (!release) {
    throw new TakoformContainerDriverError("invalid_configuration", "Customer Runner requires release pins");
  }
  if (!Array.isArray(registrations) || registrations.length === 0 || env.TAKOSUMI_RUNNER_HOST_COMPOSITION) {
    throw new TakoformContainerDriverError("invalid_configuration", "Invalid customer Takoform Container catalog");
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
      throw new TakoformContainerDriverError(
        "invalid_configuration",
        "Invalid customer Takoform Container registration",
      );
    }
    seenProfiles.add(profileId);
    reservedExecutors.add(executorId);

    const contextForRun = async (runId: string): Promise<ContainerHostContext> => {
      if (!storage) {
        throw new TakoformContainerDriverError("invalid_configuration", "Customer Runner requires a RunOwner");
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
        const checked = validateTakoformContainerConnection(
          connection,
          registration.takoform.hostOrigin,
          {
            allowWorkersDev: registration.takoform.allowWorkersDev,
            now: registration.takoform.now,
          },
        );
        if (!checked.ok) return false;
        if (registration.takoform.verifyEnrollment) {
          return (await registration.takoform.verifyEnrollment()) === true;
        }
        return true;
      } catch {
        return false;
      }
    };

    const launcher = takoformCustomerContainerLauncher(env, {
      ...registration.takoform,
      verifyEnrollment,
      profileId,
      imageDigest,
      imagePolicy: registration.imagePolicy,
      contextForRun,
    });

    profiles.push({
      ...registration.profile,
      id: profileId,
      executorId,
      executionEvidenceAuthority: {
        ...release,
        executorArtifact: { digest: imageDigest as `sha256:${string}`, immutable: true as const },
      },
    });
    connectionRunners.push({
      target: Object.freeze({ ...target }),
      host: {
        withIsolatedRunner: launcher.withIsolatedRunner,
        launchVerifier: launcher.launchVerifier!,
        imagePolicy: registration.imagePolicy,
        canRunInWorkspace: registration.canRunInWorkspace,
        async authorize(input, control) {
          if (input.workspaceId !== workspaceId) {
            throw new TakoformContainerDriverError("invalid_configuration", "Customer Runner scope unavailable");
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
