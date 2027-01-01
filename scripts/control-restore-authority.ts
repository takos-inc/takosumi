/**
 * Read-only operator check before exposing a restored Control D1 candidate.
 *
 * The reference must be an independently retained, current authority source.
 * Its digest must have been pinned outside the database being restored. This
 * module verifies row content, not the custody, age, or identity of the binding
 * supplied by the operator. A match never releases a recovery hold.
 */
import { createHash } from "node:crypto";
import type { D1Database } from "../core/adapters/storage/d1.ts";

const PAGE_SIZE = 100;
const MAX_ROWS_PER_CATEGORY = 100_000;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

type Category =
  | "schema_migrations"
  | "workspaces"
  | "workspace_members"
  | "capsules"
  | "capsule_state"
  | "capsule_members"
  | "connections"
  | "secret_blobs"
  | "provider_env_binding_sets"
  | "state_versions"
  | "workspace_billing_bindings"
  | "workspace_billing_intents"
  | "account_billing_bindings"
  | "capsule_ownership_transfers"
  | "app_credential_mint_leases"
  | "runner_profiles"
  | "install_runner_preferences"
  | "customer_runner_registrations"
  | "customer_runner_task_approvals"
  | "connection_runner_launches";

type Row = Readonly<{
  key: string;
  value: readonly (string | number | null)[];
}>;
type TableSpec = Readonly<{
  category: Category;
  table?: string;
  keySql: string;
  columns: string;
  /** Migration that created the table. An older database has no such rows. */
  since?: number;
  /** One later column, read as absent on an older database. */
  lateColumn?: { readonly name: string; readonly since: number };
  normalize: (row: Record<string, unknown>) => Row;
}>;

function string(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error("invalid authority row");
  return value;
}
function optionalString(value: unknown): string | null {
  if (value === null) return null;
  return string(value);
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("invalid authority row");
  return value;
}
function json(value: unknown): Record<string, unknown> {
  const parsed: unknown = JSON.parse(string(value));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("invalid authority row");
  return parsed as Record<string, unknown>;
}
function sha(value: unknown): string {
  return "sha256:" + createHash("sha256").update(string(value)).digest("hex");
}
function pairKey(first: unknown, second: unknown): string {
  const hex = (value: unknown) =>
    Buffer.from(string(value), "utf8").toString("hex").toUpperCase();
  return hex(first) + ":" + hex(second);
}
function member(row: Record<string, unknown>): Row {
  const value = json(row.record_json);
  const id = string(row.id),
    workspace = string(row.workspace_id),
    account = string(row.account_id);
  const status = string(row.status);
  if (
    value.id !== id ||
    value.workspaceId !== workspace ||
    value.accountId !== account ||
    value.status !== status ||
    !["active", "invited", "suspended"].includes(status) ||
    !Array.isArray(value.roles) ||
    value.roles.length < 1 ||
    value.roles.some(
      (role) =>
        typeof role !== "string" ||
        !["owner", "admin", "member", "viewer"].includes(role),
    ) ||
    new Set(value.roles).size !== value.roles.length
  )
    throw new Error("invalid authority row");
  return {
    key: id,
    value: [
      workspace,
      account,
      status,
      JSON.stringify([...value.roles].sort()),
    ],
  };
}
function connection(row: Record<string, unknown>): Row {
  const value = json(row.connection_json);
  const id = string(row.id),
    status = string(row.status),
    owner = optionalString(row.owner_account_id);
  if (
    value.id !== id ||
    value.status !== status ||
    !["pending", "verified", "revoked", "expired", "error"].includes(status) ||
    (value.ownerAccountId !== undefined && value.ownerAccountId !== owner) ||
    !["operator", "workspace", "personal"].includes(String(value.scope)) ||
    (value.workspaceId ?? null) !== row.space_id
  )
    throw new Error("invalid authority row");
  const authority = {
    scope: value.scope,
    workspaceId: value.workspaceId ?? null,
    credentialRecipe: value.credentialRecipe ?? null,
    secretPartition: value.secretPartition ?? null,
    expiresAt: value.expiresAt ?? null,
    runCredentialSettings: value.runCredentialSettings ?? null,
  };
  return {
    key: id,
    value: [
      optionalString(row.space_id),
      owner,
      status,
      sha(JSON.stringify(authority)),
    ],
  };
}

const TABLES: readonly TableSpec[] = [
  {
    category: "schema_migrations",
    keySql: "cast(version as text)",
    columns: "version, name, checksum",
    normalize: (r) => ({
      key: String(integer(r.version)),
      value: [string(r.name), string(r.checksum)],
    }),
  },
  {
    category: "workspaces",
    keySql: "id",
    columns:
      "id, owner_user_id, management_state, management_epoch, record_json",
    normalize: (r) => {
      const value = json(r.record_json);
      const id = string(r.id),
        owner = string(r.owner_user_id);
      if (
        value.id !== id ||
        value.ownerUserId !== owner ||
        !["personal", "organization"].includes(String(value.type))
      )
        throw new Error("invalid authority row");
      return {
        key: id,
        value: [
          owner,
          string(r.management_state),
          integer(r.management_epoch),
          string(value.type),
          sha(
            JSON.stringify({
              archivedAt: value.archivedAt ?? null,
              policy: value.policy ?? null,
            }),
          ),
        ],
      };
    },
  },
  {
    category: "workspace_members",
    keySql: "id",
    columns: "id, workspace_id, account_id, status, record_json",
    normalize: member,
  },
  {
    category: "capsules",
    keySql: "id",
    columns:
      "id, space_id, status, owner_account_id, ownership_epoch, management_state, management_epoch, storage_root, execution_authority_epoch",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.space_id),
        string(r.status),
        optionalString(r.owner_account_id),
        integer(r.ownership_epoch),
        string(r.management_state),
        integer(r.management_epoch),
        optionalString(r.storage_root),
        integer(r.execution_authority_epoch),
      ],
    }),
  },
  {
    category: "capsule_state",
    table: "capsules",
    keySql: "id",
    columns: "id, current_state_version_id, current_state_generation",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        optionalString(r.current_state_version_id),
        integer(r.current_state_generation),
      ],
    }),
  },
  {
    category: "capsule_members",
    keySql: "hex(capsule_id) || ':' || hex(account_id)",
    columns: "capsule_id, account_id, status",
    normalize: (r) => ({
      key: pairKey(r.capsule_id, r.account_id),
      value: [
        (() => {
          const status = string(r.status);
          if (!["active", "invited"].includes(status))
            throw new Error("invalid authority row");
          return status;
        })(),
      ],
    }),
  },
  {
    category: "connections",
    keySql: "id",
    columns: "id, space_id, owner_account_id, status, connection_json",
    normalize: connection,
  },
  {
    category: "secret_blobs",
    keySql: "id",
    columns:
      "id, connection_id, key_version, rotated_at, ciphertext, encrypted_dek, nonce, aad",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.connection_id),
        integer(r.key_version),
        optionalString(r.rotated_at),
        sha(r.ciphertext),
        sha(r.encrypted_dek),
        sha(r.nonce),
        sha(r.aad),
      ],
    }),
  },
  {
    category: "provider_env_binding_sets",
    keySql: "id",
    columns: "id, space_id, installation_id, environment, record_json",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.space_id),
        string(r.installation_id),
        string(r.environment),
        sha(r.record_json),
      ],
    }),
  },
  {
    category: "state_versions",
    keySql: "id",
    columns:
      "id, space_id, installation_id, environment, generation, object_key, digest, created_by_run_id",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.space_id),
        string(r.installation_id),
        string(r.environment),
        integer(r.generation),
        string(r.object_key),
        string(r.digest),
        string(r.created_by_run_id),
      ],
    }),
  },
  {
    category: "workspace_billing_bindings",
    keySql: "workspace_id",
    columns:
      "workspace_id, intent_id, billing_authority, workspace_ref, organization_ref",
    normalize: (r) => ({
      key: string(r.workspace_id),
      value: [
        string(r.intent_id),
        string(r.billing_authority),
        string(r.workspace_ref),
        string(r.organization_ref),
      ],
    }),
  },
  {
    category: "workspace_billing_intents",
    keySql: "workspace_id",
    columns: "workspace_id, intent_id, billing_authority, workspace_ref",
    normalize: (r) => ({
      key: string(r.workspace_id),
      value: [
        string(r.intent_id),
        string(r.billing_authority),
        string(r.workspace_ref),
      ],
    }),
  },
  {
    category: "account_billing_bindings",
    keySql: "account_id",
    columns: "account_id, billing_authority, billing_ref, organization_ref",
    normalize: (r) => ({
      key: string(r.account_id),
      value: [
        string(r.billing_authority),
        string(r.billing_ref),
        optionalString(r.organization_ref),
      ],
    }),
  },
  {
    category: "capsule_ownership_transfers",
    keySql: "id",
    columns:
      "id, capsule_id, from_account_id, to_account_id, ownership_epoch, drain_management_epoch, state",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.capsule_id),
        string(r.from_account_id),
        string(r.to_account_id),
        integer(r.ownership_epoch),
        r.drain_management_epoch === null
          ? null
          : integer(r.drain_management_epoch),
        string(r.state),
      ],
    }),
  },
  {
    category: "app_credential_mint_leases",
    keySql: "id",
    columns:
      "id, capsule_id, run_id, owner_account_id, ownership_epoch, management_epoch, actor_account_ids_json, expires_at",
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.capsule_id),
        string(r.run_id),
        string(r.owner_account_id),
        integer(r.ownership_epoch),
        integer(r.management_epoch),
        sha(r.actor_account_ids_json),
        integer(r.expires_at),
      ],
    }),
  },
  {
    category: "runner_profiles",
    keySql: "id",
    columns: "id, record_json",
    normalize: (r) => ({ key: string(r.id), value: [sha(r.record_json)] }),
  },
  {
    category: "install_runner_preferences",
    since: 80,
    keySql: "hex(actor_subject) || ':' || hex(scope_key)",
    columns: "actor_subject, scope_key, revision, runner_profile_id",
    normalize: (r) => ({
      key: pairKey(r.actor_subject, r.scope_key),
      value: [integer(r.revision), optionalString(r.runner_profile_id)],
    }),
  },
  {
    category: "customer_runner_registrations",
    since: 83,
    keySql: "id",
    columns:
      "id, profile_id, owner_account_id, workspace_id, connection_id, connection_revision, host_option_id, executor_id, image_digest, revision, status",
    lateColumn: { name: "scope_kind", since: 84 },
    normalize: (r) => ({
      key: string(r.id),
      value: [
        string(r.profile_id),
        string(r.owner_account_id),
        string(r.workspace_id),
        string(r.connection_id),
        string(r.connection_revision),
        string(r.host_option_id),
        string(r.executor_id),
        string(r.image_digest),
        integer(r.revision),
        string(r.status),
        r.scope_kind === undefined ? null : string(r.scope_kind),
      ],
    }),
  },
  {
    category: "customer_runner_task_approvals",
    since: 83,
    keySql: "invocation_digest",
    columns:
      "invocation_digest, run_id, lease_digest, profile_id, registration_id, consent_digest, invocation_json, approval_id, expires_at",
    normalize: (r) => ({
      key: string(r.invocation_digest),
      value: [
        string(r.run_id),
        string(r.lease_digest),
        string(r.profile_id),
        string(r.registration_id),
        string(r.consent_digest),
        sha(r.invocation_json),
        string(r.approval_id),
        integer(r.expires_at),
      ],
    }),
  },
  {
    category: "connection_runner_launches",
    since: 82,
    keySql: "run_id",
    columns: "run_id, approval_digest, invocation_digest",
    normalize: (r) => ({
      key: string(r.run_id),
      value: [string(r.approval_digest), string(r.invocation_digest)],
    }),
  },
];

function categoryQuery(spec: TableSpec, head: number): string {
  const columns =
    spec.lateColumn && head >= spec.lateColumn.since
      ? `${spec.columns}, ${spec.lateColumn.name}`
      : spec.columns;
  return `select ${spec.keySql} as _key, ${columns} from ${spec.table ?? spec.category} where ${spec.keySql} > ? order by ${spec.keySql} limit ${PAGE_SIZE}`;
}

/** Exact generated SELECT inventory. The CLI rejects every other statement. */
export function isControlRestoreAuthorityQuery(query: string): boolean {
  return TABLES.some(
    (spec) =>
      categoryQuery(spec, 0) === query ||
      categoryQuery(spec, Number.MAX_SAFE_INTEGER) === query,
  );
}

async function readCategory(
  db: D1Database,
  spec: TableSpec,
  head: number,
): Promise<readonly Row[]> {
  const rows: Row[] = [];
  let cursor = "";
  for (;;) {
    const result = await db
      .prepare(categoryQuery(spec, head))
      .bind(cursor)
      .all<Record<string, unknown>>();
    if (
      result.success !== true ||
      !Array.isArray(result.results) ||
      result.results.length > PAGE_SIZE
    )
      throw new Error("authority read failed");
    for (const raw of result.results) {
      const row = spec.normalize(raw);
      if (
        raw._key !== row.key ||
        row.key <= cursor ||
        row.value.some((value) => value === undefined)
      )
        throw new Error("invalid authority row");
      cursor = row.key;
      rows.push(row);
      if (rows.length > MAX_ROWS_PER_CATEGORY)
        throw new Error("authority row limit exceeded");
    }
    if (result.results.length < PAGE_SIZE) return rows;
  }
}

type Inventory = Readonly<{
  rows: ReadonlyMap<Category, readonly Row[]>;
  digest: string;
  counts: Readonly<Record<Category, number>>;
}>;
async function inventory(db: D1Database): Promise<Inventory> {
  const hash = createHash("sha256").update(
    "takosumi-control-restore-authority/v1\n",
  );
  const rows = new Map<Category, readonly Row[]>();
  const counts = {} as Record<Category, number>;
  // schema_migrations comes first and says which tables exist.
  let head = 0;
  for (const table of TABLES) {
    if (table.since !== undefined && head < table.since) {
      rows.set(table.category, []);
      counts[table.category] = 0;
      hash.update(JSON.stringify([table.category, "absent"]) + "\n");
      continue;
    }
    const records = await readCategory(db, table, head);
    if (table.category === "schema_migrations")
      head = Math.max(0, ...records.map((record) => Number(record.key)));
    rows.set(table.category, records);
    counts[table.category] = records.length;
    hash.update(JSON.stringify([table.category, records.length]) + "\n");
    for (const record of records) hash.update(JSON.stringify(record) + "\n");
  }
  if (
    !counts.schema_migrations ||
    !counts.workspaces ||
    !counts.workspace_members
  )
    throw new Error("authority evidence absent");
  return { rows, counts, digest: "sha256:" + hash.digest("hex") };
}

/** Capture only from an independently identified, retained authority reference. Pin its digest outside Control D1. */
export async function captureControlRestoreAuthorityReference(
  db: D1Database,
): Promise<{
  readonly digest: string;
  readonly counts: Readonly<Record<Category, number>>;
}> {
  try {
    const result = await inventory(db);
    if ((await inventory(db)).digest !== result.digest)
      throw new Error("authority reference changed");
    return { digest: result.digest, counts: result.counts };
  } catch {
    // Driver errors may include SQL values or object keys. This public helper
    // never lets them become operator diagnostics.
    throw new Error("authority_reference_unreadable");
  }
}

type Difference = Readonly<{
  category: Category;
  missing: number;
  extra: number;
  changed: number;
}>;
export type ControlRestoreAuthorityCheck =
  | {
      readonly status: "matched";
      readonly referenceDigest: string;
      readonly counts: Readonly<Record<Category, number>>;
    }
  | {
      readonly status: "blocked";
      readonly reason:
        | "invalid_reference"
        | "aliased_binding"
        | "reference_unreadable"
        | "candidate_unreadable"
        | "reference_changed"
        | "authority_mismatch"
        | "state_reconciliation_required";
      readonly differences?: readonly Difference[];
    };

function differences(
  reference: Inventory,
  candidate: Inventory,
): readonly Difference[] {
  const output: Difference[] = [];
  for (const table of TABLES) {
    const left = reference.rows.get(table.category) ?? [];
    const right = candidate.rows.get(table.category) ?? [];
    let l = 0,
      r = 0,
      missing = 0,
      extra = 0,
      changed = 0;
    while (l < left.length || r < right.length) {
      const a = left[l],
        b = right[r];
      if (a && (!b || a.key < b.key)) {
        missing++;
        l++;
      } else if (b && (!a || b.key < a.key)) {
        extra++;
        r++;
      } else {
        if (JSON.stringify(a?.value) !== JSON.stringify(b?.value)) changed++;
        l++;
        r++;
      }
    }
    if (missing || extra || changed)
      output.push({ category: table.category, missing, extra, changed });
  }
  return output;
}

/** Compare actual rows. Never labels a candidate safe, mutates data, or releases any hold. */
export async function verifyControlRestoreAuthority(input: {
  readonly referenceDb: D1Database;
  readonly candidateDb: D1Database;
  /** Digest captured from the trusted current authority source and retained outside both databases. */
  readonly expectedReferenceDigest: string;
}): Promise<ControlRestoreAuthorityCheck> {
  if (!DIGEST_PATTERN.test(input.expectedReferenceDigest))
    return { status: "blocked", reason: "invalid_reference" };
  if (input.referenceDb === input.candidateDb)
    return { status: "blocked", reason: "aliased_binding" };
  let reference: Inventory;
  try {
    reference = await inventory(input.referenceDb);
  } catch {
    return { status: "blocked", reason: "reference_unreadable" };
  }
  if (reference.digest !== input.expectedReferenceDigest)
    return { status: "blocked", reason: "invalid_reference" };
  let candidate: Inventory;
  try {
    candidate = await inventory(input.candidateDb);
  } catch {
    return { status: "blocked", reason: "candidate_unreadable" };
  }
  let referenceAfter: Inventory;
  try {
    referenceAfter = await inventory(input.referenceDb);
  } catch {
    return { status: "blocked", reason: "reference_unreadable" };
  }
  if (referenceAfter.digest !== reference.digest)
    return { status: "blocked", reason: "reference_changed" };
  const mismatch = differences(reference, candidate);
  return mismatch.length
    ? {
        status: "blocked",
        reason: mismatch.every(
          (value) =>
            value.category === "capsule_state" ||
            value.category === "state_versions",
        )
          ? "state_reconciliation_required"
          : "authority_mismatch",
        differences: mismatch,
      }
    : {
        status: "matched",
        referenceDigest: reference.digest,
        counts: reference.counts,
      };
}
