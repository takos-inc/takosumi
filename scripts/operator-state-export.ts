#!/usr/bin/env bun
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PartitionedSecretBoundaryCrypto, selectSecretBoundaryCrypto } from "../core/adapters/secret-store/memory.ts";
import { SqlOpenTofuControlStore } from "../core/domains/deploy-control/store_sql.ts";
import { createFileOpenTofuStateArtifactStore } from "../deploy/node-postgres/src/local-opentofu-runner.ts";
import { createPostgresPool, wrapServiceSqlClient } from "../deploy/node-postgres/src/postgres-runtime.ts";
import { checkLocalStateExportApproval, exportFrozenLocalState } from "./lib/local-operator-state-export.ts";

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log("bun --no-env-file scripts/operator-state-export.ts --case <approved-case-id>");
    return;
  }
  const env = { ...process.env };
  const approvalDirectory = env.TAKOSUMI_OPERATOR_STATE_EXPORT_APPROVAL_DIR;
  const selectedTargetId = env.TAKOSUMI_OPERATOR_STATE_EXPORT_TARGET_ID;
  const databaseUrl = env.TAKOSUMI_ACCOUNTS_DATABASE_URL;
  const root = env.TAKOSUMI_LOCAL_STATE_ARTIFACT_DIR;
  if (args.length !== 2 || args[0] !== "--case" || !approvalDirectory || !selectedTargetId ||
    !databaseUrl || !root || !isAbsolute(root)) throw new Error();
  const input = { approvalDirectory, selectedTargetId, caseId: args[1]!,
    sourceRoots: [resolve(dirname(fileURLToPath(import.meta.url)), "..")] };
  await checkLocalStateExportApproval(input);
  const crypto = selectSecretBoundaryCrypto({ env });
  if (!(crypto instanceof PartitionedSecretBoundaryCrypto)) throw new Error();
  const pool = createPostgresPool({ databaseUrl }, env);
  try {
    await exportFrozenLocalState({ ...input, store: new SqlOpenTofuControlStore({ client: wrapServiceSqlClient(pool) }),
      artifacts: createFileOpenTofuStateArtifactStore(root, crypto) });
    console.log("local_state_export_created");
  } finally {
    await pool.end().catch(() => {
      console.error("local_state_export_connection_close_failed");
      process.exitCode = 1;
    });
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch(() => {
  console.error("local_state_export_refused");
  process.exitCode = 1;
});
