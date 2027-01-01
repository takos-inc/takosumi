/**
 * Operator-only Control D1 recovery row check. No restore, write, or hold release.
 *
 * Usage: bun scripts/check-control-restore.ts capture|verify
 * Configuration is exclusively TAKOSUMI_CONTROL_RESTORE_* environment variables;
 * keep capture output and the reference DB identity in separate private custody.
 */
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from "../core/adapters/storage/d1.ts";
import { CloudflareD1RestTransport } from "../deploy/cloudflare/d1-rest-transport.ts";
import {
  captureControlRestoreAuthorityReference,
  isControlRestoreAuthorityQuery,
  verifyControlRestoreAuthority,
} from "./control-restore-authority.ts";

const API_ORIGIN = "https://api.cloudflare.com";
const PREFIX = "TAKOSUMI_CONTROL_RESTORE_";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ACCOUNT = /^[0-9a-f]{32}$/u;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;

type Mode = "capture" | "verify";
type Io = {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
};
export interface ControlRestoreCliInput {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly io?: Io;
}

function refuse(code: string): never {
  throw new Error(code);
}
function setting(
  env: ControlRestoreCliInput["env"],
  name: string,
  pattern?: RegExp,
): string {
  const value = env[PREFIX + name];
  if (
    !value ||
    value !== value.trim() ||
    /[\r\n\u0000-\u001f\u007f]/u.test(value) ||
    (pattern && !pattern.test(value))
  ) {
    refuse("configuration_invalid");
  }
  return value;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Restrict all requests, including those from the existing D1 transport. */
function restrictedFetch(
  base: typeof fetch,
  account: string,
  databaseIds: readonly string[],
): typeof fetch {
  const allowed = new Map<string, "GET" | "POST">();
  for (const id of databaseIds) {
    const path = `/client/v4/accounts/${account}/d1/database/${id}`;
    allowed.set(path, "GET");
    allowed.set(path + "/query", "POST");
  }
  return (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    if (
      url.origin !== API_ORIGIN ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      allowed.get(url.pathname) !== method
    ) {
      refuse("request_refused");
    }
    const response = await base(input, { ...init, redirect: "manual", signal: AbortSignal.timeout(60_000) });
    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      refuse("redirect_refused");
    }
    return response;
  }) as typeof fetch;
}

async function metadata(
  read: typeof fetch,
  account: string,
  id: string,
  name: string,
  token: string,
): Promise<void> {
  const url = new URL(
    `/client/v4/accounts/${account}/d1/database/${id}`,
    API_ORIGIN,
  );
  const response = await read(url, {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) refuse("database_metadata_unavailable");
  const envelope: unknown = await response.json();
  if (
    !isRecord(envelope) ||
    envelope.success !== true ||
    !isRecord(envelope.result) ||
    envelope.result.uuid !== id ||
    envelope.result.name !== name
  )
    refuse("database_identity_mismatch");
}

/** Expose only the SELECT surface of the existing REST transport to the comparison helper. */
function readOnlyDatabase(transport: CloudflareD1RestTransport): D1Database {
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrap(statement.bind(...values)),
    first: <T = unknown>() => statement.first<T>(),
    all: <T = unknown>() => statement.all<T>(),
    run: <T = unknown>(): Promise<D1Result<T>> => refuse("write_refused"),
  });
  return {
    prepare(query) {
      if (!isControlRestoreAuthorityQuery(query)) refuse("query_refused");
      return wrap(transport.prepare(query));
    },
    batch: <T = unknown>(
      _statements: readonly D1PreparedStatement[],
    ): Promise<readonly D1Result<T>[]> => refuse("batch_refused"),
  };
}

/** Returns a process exit code; never echoes configuration, request URLs, or raw driver errors. */
export async function runControlRestoreCli(
  input: ControlRestoreCliInput,
): Promise<number> {
  const io = input.io ?? {
    out: (line: string) => process.stdout.write(line + "\n"),
    err: (line: string) => process.stderr.write(line + "\n"),
  };
  try {
    const [mode, ...extra] = input.args;
    if ((mode !== "capture" && mode !== "verify") || extra.length !== 0)
      refuse("usage");
    const account = setting(input.env, "CF_ACCOUNT_ID", ACCOUNT);
    const token = setting(input.env, "CF_API_TOKEN");
    const referenceId = setting(input.env, "REFERENCE_DB_UUID", UUID);
    const referenceName = setting(input.env, "REFERENCE_DB_NAME", NAME);
    const candidateId =
      mode === "verify"
        ? setting(input.env, "CANDIDATE_DB_UUID", UUID)
        : undefined;
    const candidateName =
      mode === "verify"
        ? setting(input.env, "CANDIDATE_DB_NAME", NAME)
        : undefined;
    const digest =
      mode === "verify"
        ? setting(input.env, "REFERENCE_DIGEST", DIGEST)
        : undefined;
    if (candidateId === referenceId) refuse("aliased_database");
    const read = restrictedFetch(
      input.fetch ?? fetch,
      account,
      candidateId ? [referenceId, candidateId] : [referenceId],
    );
    await metadata(read, account, referenceId, referenceName, token);
    if (candidateId && candidateName)
      await metadata(read, account, candidateId, candidateName, token);
    const referenceDb = readOnlyDatabase(
      new CloudflareD1RestTransport({
        accountId: account,
        databaseId: referenceId,
        apiToken: token,
        fetch: read,
      }),
    );
    if (mode === "capture") {
      const captured =
        await captureControlRestoreAuthorityReference(referenceDb);
      io.out(JSON.stringify({ status: "captured", ...captured }));
      return 0;
    }
    const candidateDb = readOnlyDatabase(
      new CloudflareD1RestTransport({
        accountId: account,
        databaseId: candidateId!,
        apiToken: token,
        fetch: read,
      }),
    );
    const checked = await verifyControlRestoreAuthority({
      referenceDb,
      candidateDb,
      expectedReferenceDigest: digest!,
    });
    io.out(JSON.stringify(checked));
    return checked.status === "matched" ? 0 : 1;
  } catch (error) {
    const code =
      error instanceof Error &&
      [
        "usage",
        "configuration_invalid",
        "aliased_database",
        "request_refused",
        "redirect_refused",
        "database_metadata_unavailable",
        "database_identity_mismatch",
        "query_refused",
        "write_refused",
        "batch_refused",
        "authority_reference_unreadable",
      ].includes(error.message)
        ? error.message
        : "check_failed";
    io.err(
      code === "usage"
        ? "usage: bun scripts/check-control-restore.ts capture|verify"
        : code,
    );
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runControlRestoreCli({
    args: process.argv.slice(2),
    env: process.env,
  });
}
