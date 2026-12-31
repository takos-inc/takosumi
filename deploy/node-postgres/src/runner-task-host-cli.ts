import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import type { Server } from "node:https";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import type { DockerCommand } from "./docker-isolated-task.ts";
import { initializeEgress, runnerEgressHostnames, type RunnerEgress } from "./docker-runner-egress.ts";
import { createRunnerHttpsServer } from "./runner-https.ts";
import {
  createRunnerTaskApprovalStore,
  initializeRunnerTaskApprovalStore,
  type RunnerTaskApprovalStore,
} from "./runner-task-approvals.ts";
import { reconcileRunnerTasks, runnerTaskHandler, type DelegatedApprovalTarget } from "./runner-task-host.ts";

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const profilePattern = /^oci-[a-f0-9]{64}$/;
const certPinPattern = /^[a-f0-9]{64}$/;
const runIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const targetIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const decimalIntPattern = /^\d+$/;
const MAX_APPROVAL_TTL_SECONDS = 86_400;
const MAX_APPROVAL_TTL_MS = MAX_APPROVAL_TTL_SECONDS * 1000;

const ALLOWED_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  serve: new Set([
    "origin",
    "listen-host",
    "port",
    "db",
    "profile-id",
    "image-digest",
    "capacity",
    "cert",
    "key",
    "ca",
    "client-cert-sha256",
    "egress-host",
    "egress-gateway-image",
    "enroll",
    "settle",
    "delegate-control-approvals", "owner-account-id", "workspace-id",
    "connection-id", "connection-revision", "executor-id",
  ]),
  enroll: new Set(["db", "profile-id", "image-digest"]),
  withdraw: new Set(["db", "profile-id"]),
  approve: new Set(["db", "invocation-file", "approval-id", "expires-at", "ttl-seconds"]),
  revoke: new Set(["db", "invocation-digest"]),
  inspect: new Set(["db", "invocation-digest"]),
  list: new Set(["db"]),
  reconcile: new Set(["db", "settle"]),
  help: new Set(),
  "--help": new Set(),
  "-h": new Set(),
};

export interface RunnerTaskHostConfig {
  readonly origin: string;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly dbPath: string;
  readonly profileId: string;
  readonly imageDigest: string;
  readonly capacity: number;
  readonly clientCertificateSha256: string;
  readonly cert?: string;
  readonly key?: string;
  readonly ca?: string;
  readonly certPath?: string;
  readonly keyPath?: string;
  readonly caPath?: string;
  readonly egress?: RunnerEgress;
  /** Enrolls (profileId, imageDigest) on first boot if no enrollment exists yet.
   * Never overrides an explicitly withdrawn enrollment. */
  readonly enroll?: boolean;
  /** Explicit host-owner delegation for one pinned customer Connection. */
  readonly delegatedApproval?: DelegatedApprovalTarget;
  readonly settled?: (
    invocationDigest: string,
    runId: string,
    phase: "apply" | "destroy",
  ) => Promise<boolean>;
}

export interface RunnerTaskHostDeps {
  readonly createTask?: Parameters<typeof runnerTaskHandler>[1];
  readonly dockerCommand?: DockerCommand;
  readonly now?: () => number;
  readonly log?: (event: Record<string, unknown>) => void;
}

export interface RunningRunnerTaskHost {
  readonly server: Server;
  readonly database: DatabaseSync;
  readonly approvalStore: RunnerTaskApprovalStore;
  readonly reconciled: Readonly<{ removed: number; pending: number }>;
  readonly address: AddressInfo;
  readonly origin: string;
  close(): Promise<void>;
}

function restrictSqliteFilePermissions(dbPath: string): void {
  if (dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      chmodSync(dbPath + suffix, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOSYS" && code !== "EPERM") {
        throw error;
      }
    }
  }
}

export function openRunnerHostDatabase(dbPath: string): DatabaseSync {
  if (!dbPath || dbPath !== dbPath.trim()) {
    throw new TypeError("Invalid runner host SQLite database path");
  }
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const database = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    database.exec("pragma journal_mode = WAL");
  }
  database.exec("pragma busy_timeout = 5000");
  database.exec("pragma foreign_keys = ON");
  database.exec(`create table if not exists runner_tasks(
    invocation text primary key, approval text not null unique, run text not null unique,
    image text not null, phase text not null, expires integer not null, state text not null,
    container text
  ); create index if not exists runner_active_tasks on runner_tasks(state) where state!='removed'`);
  initializeEgress(database);
  initializeRunnerTaskApprovalStore(database);
  restrictSqliteFilePermissions(dbPath);
  return database;
}

function readPem(inline: string | undefined, path: string | undefined, label: string): string {
  if (inline !== undefined && path !== undefined) {
    throw new TypeError(`Specify either inline ${label} or ${label}Path, not both`);
  }
  const value = inline ?? (path ? readFileSync(path, "utf8") : undefined);
  if (!value || !value.includes("-----BEGIN ")) {
    throw new TypeError(`Missing or invalid PEM material for ${label}`);
  }
  return value;
}

function validateHostConfig(config: RunnerTaskHostConfig): void {
  const url = URL.parse(config.origin);
  if (!url || url.protocol !== "https:" || url.origin !== config.origin || url.username || url.password) {
    throw new TypeError("Invalid runner host origin (expected exact https:// origin)");
  }
  if (!config.listenHost || config.listenHost !== config.listenHost.trim()) {
    throw new TypeError("Invalid listenHost");
  }
  if (!Number.isSafeInteger(config.listenPort) || config.listenPort < 0 || config.listenPort > 65535) {
    throw new TypeError("Invalid listenPort");
  }
  if (!profilePattern.test(config.profileId)) {
    throw new TypeError("Invalid profileId (expected oci-<64 lowercase hex>)");
  }
  if (!digestPattern.test(config.imageDigest)) {
    throw new TypeError("Invalid imageDigest (expected sha256:<64 lowercase hex>)");
  }
  if (!Number.isSafeInteger(config.capacity) || config.capacity < 1 || config.capacity > 64) {
    throw new TypeError("Invalid capacity (expected integer 1..64)");
  }
  if (!certPinPattern.test(config.clientCertificateSha256)) {
    throw new TypeError("Invalid clientCertificateSha256 (expected 64 lowercase hex)");
  }
  if (config.egress !== undefined) {
    try { runnerEgressHostnames(config.egress); }
    catch {
      throw new TypeError("Invalid runner egress policy");
    }
  }
  const target = config.delegatedApproval;
  if (target && (!targetIdPattern.test(target.ownerAccountId) ||
      !targetIdPattern.test(target.workspaceId) || !targetIdPattern.test(target.connectionId) ||
      !runIdPattern.test(target.executorId) || !digestPattern.test(target.connectionRevision))) {
    throw new TypeError("Invalid delegated customer Runner target");
  }
}

/**
 * Exclusive startup runtime for a customer-owned Docker Runner Task Host.
 * Always runs `reconcileRunnerTasks` BEFORE opening the mTLS HTTPS listener so
 * orphaned containers/egress resources are reclaimed before admitting new work.
 */
export async function startRunnerTaskHost(
  config: RunnerTaskHostConfig,
  deps?: RunnerTaskHostDeps,
): Promise<RunningRunnerTaskHost> {
  validateHostConfig(config);
  const cert = readPem(config.cert, config.certPath, "cert");
  const key = readPem(config.key, config.keyPath, "key");
  const ca = readPem(config.ca, config.caPath, "ca");
  const emit = deps?.log ?? ((event: Record<string, unknown>) => {
    process.stdout.write(JSON.stringify(event) + "\n");
  });

  const database = openRunnerHostDatabase(config.dbPath);
  let closed = false;
  let server: Server | undefined;
  const closeDatabase = () => {
    if (closed) return;
    closed = true;
    database.close();
  };

  try {
    const approvalStore = createRunnerTaskApprovalStore(database, { now: deps?.now });
    const existingEnrollment = approvalStore.readEnrollment();
    if (
      existingEnrollment &&
      (existingEnrollment.profileId !== config.profileId ||
        existingEnrollment.imageDigest !== config.imageDigest)
    ) {
      throw new Error("Runner host database is enrolled for a different profileId or imageDigest");
    }
    if (config.enroll === true && !existingEnrollment) {
      approvalStore.enroll(config.profileId, config.imageDigest);
    }

    const reconciled = await reconcileRunnerTasks(
      database,
      config.settled ?? (async () => false),
      deps?.dockerCommand,
    );
    emit({
      event: "runner_task_host.reconciled",
      profileId: config.profileId,
      removed: reconciled.removed,
      pending: reconciled.pending,
    });

    const handle = runnerTaskHandler(
      {
        database,
        profileId: config.profileId,
        imageDigest: config.imageDigest,
        capacity: config.capacity,
        ...(config.egress ? { egress: config.egress } : {}),
        enrolled: async () => approvalStore.isEnrolled(config.profileId, config.imageDigest),
        lookupApproval: (invocationDigest) =>
          approvalStore.lookupApproval(invocationDigest, {
            profileId: config.profileId,
            imageDigest: config.imageDigest,
          }),
        ...(config.delegatedApproval ? { delegatedApproval: {
          target: config.delegatedApproval,
          approve: (input) => approvalStore.approve(input),
        } } : {}),
      },
      deps?.createTask,
    );

    const httpsServer = createRunnerHttpsServer({
      origin: config.origin,
      cert,
      key,
      ca,
      clientCertificateSha256: config.clientCertificateSha256,
      handle,
    });
    server = httpsServer;

    const address = await new Promise<AddressInfo>((resolveAddr, rejectAddr) => {
      const onError = (error: Error) => {
        httpsServer.off("listening", onListening);
        rejectAddr(error);
      };
      const onListening = () => {
        httpsServer.off("error", onError);
        const addr = httpsServer.address();
        if (!addr || typeof addr === "string") {
          rejectAddr(new Error("Runner HTTPS listener did not bind a TCP address"));
          return;
        }
        resolveAddr(addr);
      };
      httpsServer.once("error", onError);
      httpsServer.once("listening", onListening);
      httpsServer.listen(config.listenPort, config.listenHost);
    });

    emit({
      event: "runner_task_host.listening",
      origin: config.origin,
      host: address.address,
      port: address.port,
      profileId: config.profileId,
      imageDigest: config.imageDigest,
      capacity: config.capacity,
      enrolled: approvalStore.isEnrolled(config.profileId, config.imageDigest),
    });

    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= (async () => {
        try {
          if (httpsServer.listening) {
            await new Promise<void>((resolveClose) => {
              const force = setTimeout(() => {
                httpsServer.closeAllConnections?.();
                resolveClose();
              }, 5_000);
              httpsServer.close(() => {
                clearTimeout(force);
                resolveClose();
              });
              httpsServer.closeIdleConnections?.();
            });
          }
        } finally {
          closeDatabase();
        }
      })();
      return closing;
    };

    return Object.freeze({
      server: httpsServer,
      database,
      approvalStore,
      reconciled: Object.freeze(reconciled),
      address,
      origin: config.origin,
      close,
    });
  } catch (error) {
    if (server?.listening) {
      server.close();
      server.closeAllConnections?.();
    }
    closeDatabase();
    throw error;
  }
}

interface ParsedArgs {
  readonly command: string;
  readonly flags: ReadonlyMap<string, readonly string[]>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = "--help", ...rest] = argv;
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--") || token === "--") {
      throw new TypeError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf("=");
    let name: string;
    let value: string;
    if (eq > 0) {
      name = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      name = token.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        value = "true";
      } else {
        value = next;
        i++;
      }
    }
    if (!name) {
      throw new TypeError(`Invalid flag syntax: ${token}`);
    }
    const list = flags.get(name) ?? [];
    list.push(value);
    flags.set(name, list);
  }
  return { command, flags };
}

function assertAllowedFlags(
  command: string,
  flags: ReadonlyMap<string, readonly string[]>,
): void {
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) {
    throw new TypeError(`Unknown command: ${command}`);
  }
  for (const name of flags.keys()) {
    if (!allowed.has(name)) {
      throw new TypeError(`Unknown flag --${name} for ${command}`);
    }
  }
}

function singleFlag(flags: ReadonlyMap<string, readonly string[]>, name: string): string | undefined {
  const values = flags.get(name);
  if (!values || values.length === 0) return undefined;
  if (values.length > 1) throw new TypeError(`Duplicate flag --${name}`);
  return values[0];
}

function requiredFlag(flags: ReadonlyMap<string, readonly string[]>, name: string): string {
  const value = singleFlag(flags, name);
  if (!value || value === "true") throw new TypeError(`Missing required flag --${name}`);
  return value;
}

function parseStrictInteger(raw: string, label: string, min: number, max: number): number {
  if (!decimalIntPattern.test(raw)) {
    throw new TypeError(`Invalid ${label} (expected decimal integer ${min}..${max})`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`Invalid ${label} (expected decimal integer ${min}..${max})`);
  }
  return value;
}

function parseSettlementEntries(entries: readonly string[]) {
  const settled = new Set<string>();
  for (const entry of entries) {
    const match = /^(sha256:[a-f0-9]{64}):([a-zA-Z0-9][a-zA-Z0-9._-]{0,127}):(apply|destroy)$/.exec(entry);
    if (!match || !runIdPattern.test(match[2]!)) {
      throw new TypeError("Invalid --settle value (expected sha256:<hex>:<runId>:<apply|destroy>)");
    }
    settled.add(`${match[1]}|${match[2]}|${match[3]}`);
  }
  return async (invocationDigest: string, runId: string, phase: "apply" | "destroy") =>
    settled.has(`${invocationDigest}|${runId}|${phase}`);
}

export function parseRunnerTaskHostServeConfig(
  flags: ReadonlyMap<string, readonly string[]>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RunnerTaskHostConfig {
  assertAllowedFlags("serve", flags);
  const pick = (flag: string, envName: string): string | undefined => {
    const fromFlag = singleFlag(flags, flag);
    return fromFlag !== undefined ? fromFlag : env[envName];
  };
  const req = (flag: string, envName: string): string => {
    const value = pick(flag, envName);
    if (!value || value === "true") throw new TypeError(`Missing --${flag} (or ${envName})`);
    return value;
  };
  const origin = req("origin", "TAKOSUMI_RUNNER_HOST_ORIGIN");
  const parsedOrigin = URL.parse(origin);
  if (!parsedOrigin || parsedOrigin.protocol !== "https:" || parsedOrigin.origin !== origin) {
    throw new TypeError("Invalid --origin (expected exact https:// origin)");
  }
  const defaultPort = parsedOrigin.port ? Number(parsedOrigin.port) : 443;
  const portText = pick("port", "TAKOSUMI_RUNNER_HOST_PORT");
  const listenPort =
    portText !== undefined ? parseStrictInteger(portText, "--port", 0, 65535) : defaultPort;
  const capacityText = pick("capacity", "TAKOSUMI_RUNNER_HOST_CAPACITY");
  const capacity =
    capacityText !== undefined ? parseStrictInteger(capacityText, "--capacity", 1, 64) : 1;
  const egressHostFlags = flags.get("egress-host");
  const egressHosts = egressHostFlags?.length ? [...egressHostFlags] :
    env.TAKOSUMI_RUNNER_HOST_EGRESS_HOST?.split(",");
  const egressGatewayImage = pick("egress-gateway-image", "TAKOSUMI_RUNNER_HOST_EGRESS_GATEWAY_IMAGE");
  if ((egressHosts !== undefined) !== (egressGatewayImage !== undefined)) {
    throw new TypeError("Both --egress-host and --egress-gateway-image must be provided together");
  }
  const enrollFlag = singleFlag(flags, "enroll");
  if (enrollFlag !== undefined && enrollFlag !== "true") {
    throw new TypeError("Invalid --enroll flag (boolean switch takes no value)");
  }
  const enrollEnv = env.TAKOSUMI_RUNNER_HOST_ENROLL;
  if (enrollEnv !== undefined && enrollEnv !== "0" && enrollEnv !== "1") {
    throw new TypeError("Invalid TAKOSUMI_RUNNER_HOST_ENROLL (expected '0' or '1')");
  }
  const enroll = enrollFlag === "true" || enrollEnv === "1";
  const delegateFlag = singleFlag(flags, "delegate-control-approvals");
  const delegateEnv = env.TAKOSUMI_RUNNER_HOST_DELEGATE_CONTROL_APPROVALS;
  if (delegateFlag !== undefined && delegateFlag !== "true" ||
      delegateEnv !== undefined && delegateEnv !== "0" && delegateEnv !== "1") {
    throw new TypeError("Invalid delegated approval switch");
  }
  const delegated = delegateFlag === "true" || delegateEnv === "1";
  const fields = [
    pick("owner-account-id", "TAKOSUMI_RUNNER_HOST_OWNER_ACCOUNT_ID"),
    pick("workspace-id", "TAKOSUMI_RUNNER_HOST_WORKSPACE_ID"),
    pick("connection-id", "TAKOSUMI_RUNNER_HOST_CONNECTION_ID"),
    pick("connection-revision", "TAKOSUMI_RUNNER_HOST_CONNECTION_REVISION"),
    pick("executor-id", "TAKOSUMI_RUNNER_HOST_EXECUTOR_ID"),
  ] as const;
  if (delegated !== fields.some(value => value !== undefined) ||
      delegated && fields.some(value => !value || value === "true")) {
    throw new TypeError("Delegated approval requires an explicit exact customer target");
  }
  const egress: RunnerEgress | undefined = egressHosts !== undefined && egressGatewayImage !== undefined
    ? egressHosts.length === 1
      ? { hostname: egressHosts[0]!, gatewayImage: egressGatewayImage }
      : { hostnames: egressHosts, gatewayImage: egressGatewayImage }
    : undefined;
  if (egress) {
    try { runnerEgressHostnames(egress); }
    catch { throw new TypeError("Invalid runner egress policy"); }
  }
  return {
    origin,
    listenHost: pick("listen-host", "TAKOSUMI_RUNNER_HOST_LISTEN_HOST") ?? "127.0.0.1",
    listenPort,
    dbPath: req("db", "TAKOSUMI_RUNNER_HOST_DB"),
    profileId: req("profile-id", "TAKOSUMI_RUNNER_HOST_PROFILE_ID"),
    imageDigest: req("image-digest", "TAKOSUMI_RUNNER_HOST_IMAGE_DIGEST"),
    capacity,
    certPath: req("cert", "TAKOSUMI_RUNNER_HOST_TLS_CERT"),
    keyPath: req("key", "TAKOSUMI_RUNNER_HOST_TLS_KEY"),
    caPath: req("ca", "TAKOSUMI_RUNNER_HOST_TLS_CA"),
    clientCertificateSha256: req("client-cert-sha256", "TAKOSUMI_RUNNER_HOST_CLIENT_CERT_SHA256"),
    ...(egress ? { egress } : {}),
    enroll,
    ...(delegated ? { delegatedApproval: {
      ownerAccountId: fields[0]!, workspaceId: fields[1]!, connectionId: fields[2]!,
      connectionRevision: fields[3]!, executorId: fields[4]!,
    } } : {}),
    settled: parseSettlementEntries(flags.get("settle") ?? []),
  };
}

function parseExpiresAt(flags: ReadonlyMap<string, readonly string[]>, nowMs: number): number {
  const explicit = singleFlag(flags, "expires-at");
  const ttl = singleFlag(flags, "ttl-seconds");
  if (explicit !== undefined && ttl !== undefined) {
    throw new TypeError("Specify either --expires-at or --ttl-seconds, not both");
  }
  if (explicit !== undefined) {
    if (!explicit || explicit === "true") {
      throw new TypeError("Invalid --expires-at (missing value)");
    }
    const numeric = decimalIntPattern.test(explicit) ? Number(explicit) : Date.parse(explicit);
    if (
      !Number.isSafeInteger(numeric) ||
      numeric <= nowMs ||
      numeric > nowMs + MAX_APPROVAL_TTL_MS
    ) {
      throw new TypeError(
        `Invalid --expires-at (must be a future timestamp within ${MAX_APPROVAL_TTL_SECONDS} seconds)`,
      );
    }
    return numeric;
  }
  if (ttl !== undefined) {
    const seconds = parseStrictInteger(ttl, "--ttl-seconds", 1, MAX_APPROVAL_TTL_SECONDS);
    return nowMs + seconds * 1000;
  }
  throw new TypeError("Missing --expires-at or --ttl-seconds");
}

function usage(): string {
  return [
    "Usage: bun deploy/node-postgres/src/runner-task-host-cli.ts <command> [flags]",
    "",
    "Commands:",
    "  serve      Reconcile orphaned Docker tasks, then serve the mTLS runner host",
    "             Optional --delegate-control-approvals pins owner-account-id, workspace-id,",
    "             connection-id, connection-revision and executor-id; manual approve stays default",
    "  enroll     Persist active host enrollment for a pinned (profileId, imageDigest)",
    "  withdraw   Withdraw live host enrollment immediately",
    "  approve    Persist a single-use launch approval for an exact invocation JSON",
    "  revoke     Revoke a launch approval by invocationDigest",
    "  inspect    Inspect an approval and task consumption state by invocationDigest",
    "  list       List persisted approvals and consumption states",
    "  reconcile  Run offline orphan/egress reconciliation",
  ].join("\n") + "\n";
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly deps?: RunnerTaskHostDeps;
}

export async function runRunnerTaskHostCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  const { command, flags } = parseArgs(argv);
  assertAllowedFlags(command, flags);

  if (command === "--help" || command === "-h" || command === "help") {
    io.stdout(usage());
    return 0;
  }

  const now = io.deps?.now ?? Date.now;

  if (command === "enroll") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const store = createRunnerTaskApprovalStore(db, { now });
      const record = store.enroll(
        requiredFlag(flags, "profile-id"),
        requiredFlag(flags, "image-digest"),
      );
      io.stdout(JSON.stringify(record) + "\n");
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === "withdraw") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const store = createRunnerTaskApprovalStore(db, { now });
      const profileId = singleFlag(flags, "profile-id");
      if (profileId === "" || profileId === "true") {
        throw new TypeError("Invalid --profile-id");
      }
      const record = store.withdraw(profileId);
      io.stdout(JSON.stringify({ enrollment: record }) + "\n");
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === "approve") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const store = createRunnerTaskApprovalStore(db, { now });
      const invocationPath = requiredFlag(flags, "invocation-file");
      const rawInvocation = JSON.parse(readFileSync(invocationPath, "utf8")) as ConnectionRunnerInvocation;
      const approvalId = requiredFlag(flags, "approval-id");
      const expiresAt = parseExpiresAt(flags, now());
      const summary = await store.approve({
        invocation: rawInvocation,
        approval: {
          executionApproved: true,
          spendingApproved: true,
          approvalId,
          expiresAt,
        },
      });
      io.stdout(JSON.stringify(summary) + "\n");
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === "revoke") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const store = createRunnerTaskApprovalStore(db, { now });
      const result = store.revoke(requiredFlag(flags, "invocation-digest"));
      io.stdout(JSON.stringify(result) + "\n");
      return result.found ? 0 : 1;
    } finally {
      db.close();
    }
  }

  if (command === "inspect") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const store = createRunnerTaskApprovalStore(db, { now });
      const result = store.inspect(requiredFlag(flags, "invocation-digest"));
      io.stdout(JSON.stringify({ approval: result ?? null }) + "\n");
      return result ? 0 : 1;
    } finally {
      db.close();
    }
  }

  if (command === "list") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const store = createRunnerTaskApprovalStore(db, { now });
      io.stdout(
        JSON.stringify({
          enrollment: store.readEnrollment(),
          approvals: store.list(),
        }) + "\n",
      );
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === "reconcile") {
    const db = openRunnerHostDatabase(requiredFlag(flags, "db"));
    try {
      const settled = parseSettlementEntries(flags.get("settle") ?? []);
      const result = await reconcileRunnerTasks(db, settled, io.deps?.dockerCommand);
      io.stdout(JSON.stringify(result) + "\n");
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === "serve") {
    const config = parseRunnerTaskHostServeConfig(flags, io.env ?? process.env);
    // A supervisor can signal the process as soon as it receives the listening
    // event. Keep both handlers installed until the listener and DB are closed.
    const shutdown = Promise.withResolvers<NodeJS.Signals>();
    const onTerm = () => shutdown.resolve("SIGTERM");
    const onInt = () => shutdown.resolve("SIGINT");
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);
    try {
      const running = await startRunnerTaskHost(config, {
        ...io.deps,
        log: (event) => io.stdout(JSON.stringify(event) + "\n"),
      });
      const signal = await shutdown.promise;
      try {
        io.stdout(JSON.stringify({ event: "runner_task_host.stopping", signal }) + "\n");
      } finally {
        await running.close();
      }
      io.stdout(JSON.stringify({ event: "runner_task_host.stopped", signal }) + "\n");
      return 0;
    } finally {
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInt);
    }
  }

  throw new TypeError(`Unknown command: ${command}`);
}

const isMain =
  (import.meta as ImportMeta & { readonly main?: boolean }).main === true ||
  (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));

if (isMain) {
  runRunnerTaskHostCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(JSON.stringify({ event: "runner_task_host.error", message }) + "\n");
      process.exitCode = 1;
    },
  );
}
