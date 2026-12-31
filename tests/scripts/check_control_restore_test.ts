import { expect, test } from "bun:test";
import { SqliteFakeD1 } from "../helpers/deploy-control/sqlite_fake_d1.ts";
import {
  CloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../worker/src/d1_opentofu_store.ts";
import { WorkspacesService } from "../../core/domains/workspaces/mod.ts";
import { runControlRestoreCli } from "../../scripts/check-control-restore.ts";

const ACCOUNT = "a".repeat(32);
const TOKEN = "synthetic-token-never-output";
const REFERENCE = "11111111-2222-4333-8444-555555555555";
const CANDIDATE = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const env = {
  TAKOSUMI_CONTROL_RESTORE_CF_ACCOUNT_ID: ACCOUNT,
  TAKOSUMI_CONTROL_RESTORE_CF_API_TOKEN: TOKEN,
  TAKOSUMI_CONTROL_RESTORE_REFERENCE_DB_UUID: REFERENCE,
  TAKOSUMI_CONTROL_RESTORE_REFERENCE_DB_NAME: "reference-control",
  TAKOSUMI_CONTROL_RESTORE_CANDIDATE_DB_UUID: CANDIDATE,
  TAKOSUMI_CONTROL_RESTORE_CANDIDATE_DB_NAME: "candidate-control",
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture() {
  const reference = new SqliteFakeD1(),
    candidate = new SqliteFakeD1();
  const stores = new Map<string, SqliteFakeD1>([
    [REFERENCE, reference],
    [CANDIDATE, candidate],
  ]);
  const workspaceId = "ws_restore_cli";
  for (const db of [reference, candidate]) {
    await ensureD1OpenTofuLedgerSchema(db);
    const store = new CloudflareD1OpenTofuControlStore(db);
    let serial = 0;
    const service = new WorkspacesService({
      store,
      newId: (kind) => `${kind}_cli_${++serial}`,
      now: () => new Date("2026-12-29T14:00:00.000Z"),
    });
    await service.createWorkspaceForSharedAccount({
      handle: "restore-cli",
      displayName: "Restore CLI",
      type: "organization",
      ownerUserId: "owner",
    });
    // The first generated id is the Workspace id.
    const ws = await store.getWorkspace("ws_cli_1");
    if (!ws) throw new Error("fixture Workspace absent");
    await service.upsertWorkspaceMember({
      workspaceId: ws.id,
      actorAccountId: "owner",
      accountId: "guest",
      roles: ["member"],
      status: "active",
    });
  }
  const source = new CloudflareD1OpenTofuControlStore(reference);
  const guest = await source.getWorkspaceMember("ws_cli_1", "guest");
  if (!guest) throw new Error("fixture member absent");
  await source.putWorkspaceMember({ ...guest, status: "suspended" });
  return { stores, reference, candidate, workspaceId };
}

function api(
  f: Fixture,
  options: {
    metadataMismatch?: boolean;
    metadataNameMismatch?: boolean;
    redirect?: boolean;
    queryFailure?: boolean;
  } = {},
) {
  const requests: {
    method: string;
    path: string;
    redirect: RequestRedirect | undefined;
    sql?: string;
  }[] = [];
  const fetcher = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    expect(url.origin).toBe("https://api.cloudflare.com");
    expect(url.search).toBe("");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    );
    requests.push({ method, path: url.pathname, redirect: init?.redirect });
    if (options.redirect)
      return new Response(null, {
        status: 302,
        headers: { location: "https://untrusted.invalid/" },
      });
    const matched =
      /^\/client\/v4\/accounts\/[^/]+\/d1\/database\/([^/]+)(\/query)?$/u.exec(
        url.pathname,
      );
    if (!matched) throw new Error("unexpected test request");
    const id = matched[1]!;
    if (!matched[2])
      return Response.json({
        success: true,
        result: {
          uuid: options.metadataMismatch && id === CANDIDATE ? REFERENCE : id,
          name:
            options.metadataNameMismatch && id === CANDIDATE
              ? "wrong-candidate"
              : id === REFERENCE
                ? "reference-control"
                : "candidate-control",
        },
      });
    if (options.queryFailure)
      return Response.json({ success: false }, { status: 503 });
    const db = f.stores.get(id);
    if (!db) throw new Error("unknown test DB");
    const body = JSON.parse(String(init?.body)) as {
      sql: string;
      params?: readonly string[];
    };
    expect(body.sql.trimStart().toLowerCase().startsWith("select ")).toBe(true);
    expect(JSON.stringify(body.params ?? [])).not.toContain("\\u0000");
    requests[requests.length - 1]!.sql = body.sql;
    const statement = db.prepare(body.sql).bind(...(body.params ?? []));
    const result = await statement.all();
    return Response.json({ success: true, result: [result] });
  }) as typeof fetch;
  return { fetcher, requests };
}
function output() {
  const stdout: string[] = [],
    stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      out: (s: string) => stdout.push(s),
      err: (s: string) => stderr.push(s),
    },
  };
}

test("CLI captures a pinned reference and refuses stale authority without leaking identifiers", async () => {
  const f = await fixture();
  const a = api(f),
    out = output();
  expect(
    await runControlRestoreCli({
      args: ["capture"],
      env,
      fetch: a.fetcher,
      io: out.io,
    }),
  ).toBe(0);
  expect(out.stderr).toEqual([]);
  const captured = JSON.parse(out.stdout[0]!) as {
    digest: string;
    counts: Record<string, number>;
  };
  expect(captured.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  expect(captured.counts.workspace_members).toBe(2);
  expect(
    a.requests.every(
      (request) => request.method === "GET" || request.method === "POST",
    ),
  ).toBe(true);
  const verify = output();
  expect(
    await runControlRestoreCli({
      args: ["verify"],
      env: {
        ...env,
        TAKOSUMI_CONTROL_RESTORE_REFERENCE_DIGEST: captured.digest,
      },
      fetch: a.fetcher,
      io: verify.io,
    }),
  ).toBe(1);
  expect(JSON.parse(verify.stdout[0]!)).toMatchObject({
    status: "blocked",
    reason: "authority_mismatch",
    differences: [
      expect.objectContaining({ category: "workspace_members", changed: 1 }),
    ],
  });
  const text = [
    ...out.stdout,
    ...out.stderr,
    ...verify.stdout,
    ...verify.stderr,
  ].join("\n");
  for (const sensitive of [
    TOKEN,
    ACCOUNT,
    REFERENCE,
    CANDIDATE,
    "guest",
    '\"owner\"',
    "ws_cli_1",
  ])
    expect(text).not.toContain(sensitive);
  const source = new CloudflareD1OpenTofuControlStore(f.candidate);
  const guest = await source.getWorkspaceMember("ws_cli_1", "guest");
  if (!guest) throw new Error("fixture member absent");
  await source.putWorkspaceMember({ ...guest, status: "suspended" });
  const equal = output();
  expect(
    await runControlRestoreCli({
      args: ["verify"],
      env: {
        ...env,
        TAKOSUMI_CONTROL_RESTORE_REFERENCE_DIGEST: captured.digest,
      },
      fetch: a.fetcher,
      io: equal.io,
    }),
  ).toBe(0);
  expect(JSON.parse(equal.stdout[0]!)).toMatchObject({
    status: "matched",
    referenceDigest: captured.digest,
  });
});

test("CLI rejects wrong metadata, same UUID, redirect, missing digest, and failed reads", async () => {
  const f = await fixture();
  for (const [overrides, options, reason] of [
    [
      { TAKOSUMI_CONTROL_RESTORE_CANDIDATE_DB_UUID: REFERENCE },
      {},
      "aliased_database",
    ],
    [
      { TAKOSUMI_CONTROL_RESTORE_REFERENCE_DIGEST: undefined },
      {},
      "configuration_invalid",
    ],
    [{}, { metadataMismatch: true }, "database_identity_mismatch"],
    [{}, { metadataNameMismatch: true }, "database_identity_mismatch"],
    [{}, { redirect: true }, "redirect_refused"],
  ] as const) {
    const a = api(f, options),
      out = output();
    expect(
      await runControlRestoreCli({
        args: ["verify"],
        env: {
          ...env,
          TAKOSUMI_CONTROL_RESTORE_REFERENCE_DIGEST: `sha256:${"0".repeat(64)}`,
          ...overrides,
        },
        fetch: a.fetcher,
        io: out.io,
      }),
    ).toBe(1);
    expect(out.stdout).toEqual([]);
    expect(out.stderr).toEqual([reason]);
    expect(out.stderr.join()).not.toContain(TOKEN);
  }
  const failedRead = output();
  expect(
    await runControlRestoreCli({
      args: ["verify"],
      env: {
        ...env,
        TAKOSUMI_CONTROL_RESTORE_REFERENCE_DIGEST: `sha256:${"0".repeat(64)}`,
      },
      fetch: api(f, { queryFailure: true }).fetcher,
      io: failedRead.io,
    }),
  ).toBe(1);
  expect(JSON.parse(failedRead.stdout[0]!)).toMatchObject({
    status: "blocked",
    reason: "reference_unreadable",
  });
  expect(failedRead.stderr).toEqual([]);

  const out = output();
  expect(
    await runControlRestoreCli({
      args: ["capture", "unexpected"],
      env,
      io: out.io,
    }),
  ).toBe(1);
  expect(out.stderr[0]).toContain("usage:");
});

test("REST pagination uses ASCII composite keys and malformed role arrays fail closed", async () => {
  const f = await fixture();
  for (const db of [f.reference, f.candidate]) {
    for (let i = 0; i < 101; i++) {
      await db
        .prepare(
          "insert into capsule_members(capsule_id,account_id,status,created_at,updated_at) values (?,?,?,?,?)",
        )
        .bind(
          "cap_ascii",
          `acct_${i.toString().padStart(4, "0")}`,
          "active",
          "2026-12-29T14:00:00.000Z",
          "2026-12-29T14:00:00.000Z",
        )
        .run();
    }
  }
  const a = api(f),
    out = output();
  expect(
    await runControlRestoreCli({
      args: ["capture"],
      env,
      fetch: a.fetcher,
      io: out.io,
    }),
  ).toBe(0);
  const captured = JSON.parse(out.stdout[0]!) as {
    counts: Record<string, number>;
  };
  expect(captured.counts.capsule_members).toBe(101);
  expect(
    a.requests.filter((request) =>
      request.sql?.includes("from capsule_members"),
    ).length,
  ).toBeGreaterThan(2);
  const guest = await f.reference
    .prepare("select record_json from workspace_members where account_id=?")
    .bind("guest")
    .first<{ record_json: string }>();
  if (!guest) throw new Error("fixture member absent");
  const invalid = { ...JSON.parse(guest.record_json), roles: [["member"]] };
  await f.reference
    .prepare("update workspace_members set record_json=? where account_id=?")
    .bind(JSON.stringify(invalid), "guest")
    .run();
  const malformed = output();
  expect(
    await runControlRestoreCli({
      args: ["capture"],
      env,
      fetch: a.fetcher,
      io: malformed.io,
    }),
  ).toBe(1);
  expect(malformed.stdout).toEqual([]);
  expect(malformed.stderr).toEqual(["authority_reference_unreadable"]);
});
