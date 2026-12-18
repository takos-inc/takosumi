import { randomUUID } from "node:crypto";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";

export async function dockerLaunchFixture(imageDigest: string) {
  const client = await PGliteSqlClient.create();
  const runId = randomUUID();
  const input = {
    runId, planRunId: runId, imageDigest, phase: "plan" as const,
    connectionId: "conn", profileId: "profile", ownerAccountId: "owner", requestedBy: "owner",
    workspaceId: "workspace", capsuleId: "capsule", executorId: "docker", connectionRevision: "revision",
  };
  const approval = { approvalId: randomUUID(), expiresAt: Date.now() + 120_000, executionApproved: true, spendingApproved: true };
  const control = { runLease: { runId, leaseToken: randomUUID() } };
  const digest = await stableJsonDigest(input);
  await client.query(`insert into takosumi_runs(id,kind,space_id,installation_id,status,lease_token,heartbeat_at,created_at,run_json)
    values ($1,'plan','workspace','capsule','running',$2,$3,'1','{}')`, [runId, control.runLease.leaseToken, Date.now()]);
  await client.query(`insert into takosumi_connection_runner_launches(run_id,approval_digest,invocation_digest)
    values ($1,$2,$3)`, [runId, await stableJsonDigest(approval.approvalId), digest]);
  return { client, input, control, approval, runId, digest };
}
