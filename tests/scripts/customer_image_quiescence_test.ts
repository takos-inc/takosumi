import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { CustomerCloudflareRunnerEnvPin } from "../../worker/src/customer_runner_env.ts";
import { assertCustomerImageQuiescence } from "../../scripts/customer-image-quiescence.ts";

const dbId = "33333333-2222-4444-9999-111111111111";
const owner = "owner_a", workspace = "workspace_a", connection = "connection_a";
const image = (digit: string) => `sha256:${digit.repeat(64)}`;
function pin(digit: string, account = false): CustomerCloudflareRunnerEnvPin {
  return { kind: "cloudflare", profileId: `oci-${digit.repeat(64)}`, connectionId: connection,
    ownerAccountId: owner, workspaceId: workspace,
    executorId: account ? "customer.cloudflare.account" : "customer.cloudflare",
    imageDigest: image(digit === "1" || digit === "2" ? "a" : "b"), accountId: "a".repeat(32),
    imageName: "runner", instance: "standard-1", serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST",
    launchAuthority: "private-container-host-v1", ...(account ? { registrationScope: "account" } : {}) };
}
const prior = [pin("1"), pin("2", true)] as const;
const next = [pin("3"), pin("4", true)] as const;

function fixture() {
  const db = new Database(":memory:");
  db.exec(`create table schema_migrations(version integer primary key);
    insert into schema_migrations values(84);
    create table customer_runner_registrations (
      id text primary key,profile_id text,owner_account_id text,workspace_id text,
      connection_id text,connection_revision text,host_option_id text,executor_id text,image_digest text,
      scope_kind text,status text);
    create table runs(id text primary key,space_id text,status text,run_json text);
    create table customer_runner_task_approvals (
      profile_id text,run_id text,registration_id text,invocation_json text);
    create table connection_runner_launches(run_id text primary key);`);
  const get = async (path: string, request?: { sql: string; params: unknown[] }) => {
    expect(path).toBe(`/d1/database/${dbId}/query`);
    expect(request?.sql.trim().toLowerCase()).toMatch(/^(select|with)\b/);
    return [{ success: true, results: db.prepare(request!.sql).all(...request!.params as []) }];
  };
  const register = (p: CustomerCloudflareRunnerEnvPin, status: string, id = "registration") => db.prepare(`insert into customer_runner_registrations
    values(?,?,?,?,?,?,?,?,?,?,?)`).run(id,p.profileId,p.ownerAccountId,p.workspaceId,p.connectionId,
      image("c"),
      p.profileId,p.executorId,p.imageDigest,p.registrationScope ?? "workspace",status);
  const run = (p: CustomerCloudflareRunnerEnvPin, status: string, id = "run", space = workspace,
    assignment = false, errorCode?: string) => db.prepare("insert into runs values(?,?,?,?)").run(id,space,status,
      JSON.stringify({ id, workspaceId: space, status, runnerProfileId: p.profileId,
        ...(assignment ? { runnerAssignment: { runnerProfileId: p.profileId } } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(["succeeded", "failed", "cancelled", "expired"].includes(status)
          ? { finishedAt: "2026-12-28T00:00:00.000Z" } : {}) }));
  const approve = (p: CustomerCloudflareRunnerEnvPin, id = "run", registrationId = "registration") =>
    db.prepare("insert into customer_runner_task_approvals values(?,?,?,?)")
      .run(p.profileId,id,registrationId,JSON.stringify({ profileId: p.profileId, runId: id }));
  const launch = (id = "run") => db.prepare("insert into connection_runner_launches values(?)").run(id);
  const check = (priorRevision?: string) => assertCustomerImageQuiescence(get,dbId,prior,next,priorRevision);
  return { db, get, register, run, approve, launch, check };
}

test("empty customer state and settled retired history permit a new image", async () => {
  const x = fixture();
  try {
    await x.check();
    x.register(prior[0],"retired");
    x.run(prior[0],"succeeded", "run", workspace, true);
    x.approve(prior[0]);
    x.launch();
    await x.check();
    x.run(prior[1],"failed", "failed_run");
    await x.check();
    x.db.prepare("insert into runs values(?,?,?,?)").run("other_customer","workspace_b","queued",
      JSON.stringify({ id: "other_customer", workspaceId: "workspace_b", status: "queued",
        runnerProfileId: "oci-" + "9".repeat(64) }));
    const otherRunner = pin("9");
    x.run(otherRunner,"succeeded","other_runner_run");
    x.approve(otherRunner,"other_runner_run","other_registration");
    x.launch("other_runner_run");
    await x.check();
  } finally { x.db.close(); }
});

test("historical revision proof remains present and exact through the image cutoff", async () => {
  const x = fixture();
  try {
    await expect(x.check(image("c"))).rejects.toThrow("customer_staging_image_old_registration_missing");
    x.register(prior[0], "retired");
    await x.check(image("c"));
    await expect(x.check(image("d"))).rejects.toThrow("customer_staging_image_registration_shape");
    x.db.prepare("delete from customer_runner_registrations").run();
    await expect(x.check(image("c"))).rejects.toThrow("customer_staging_image_old_registration_missing");
  } finally { x.db.close(); }
});

test("old active registration, pending run and unknown status stop the switch", async () => {
  for (const status of ["active", "queued", "running", "waiting_approval", "mystery"]) {
    const x = fixture();
    try {
      if (status === "active") x.register(prior[0],"active");
      else x.run(prior[0],status,status);
      await expect(x.check()).rejects.toThrow(status === "active"
        ? "customer_staging_image_old_registration" : "customer_staging_image_old_run");
    } finally { x.db.close(); }
  }
});

test("other-Workspace use of the account profile and uncertain terminal mutation stop the switch", async () => {
  for (const problem of ["cross_workspace", "uncertain", "lifecycle"] as const) {
    const x = fixture();
    try {
      if (problem === "cross_workspace") x.run(prior[1],"succeeded","run","workspace_b");
      else x.run(prior[0],"failed","run",workspace,false,
        problem === "uncertain" ? "runner_mutation_indeterminate" : "capsule_lifecycle_action_failed");
      await expect(x.check()).rejects.toThrow(problem === "cross_workspace"
        ? "customer_staging_image_run_shape" : "customer_staging_image_old_recovery");
    } finally { x.db.close(); }
  }
});

test("old orphan or in-flight approval and launch are not treated as settled", async () => {
  const x = fixture();
  try {
    x.register(prior[0],"retired");
    x.approve(prior[0]);
    await expect(x.check()).rejects.toThrow("customer_staging_image_old_approval");
    x.run(prior[0],"succeeded");
    await x.check();
    x.launch();
    await x.check();
    x.db.prepare("delete from customer_runner_task_approvals").run();
    await expect(x.check()).rejects.toThrow("customer_staging_image_old_launch");
  } finally { x.db.close(); }
});

test("any new profile registration, run, or approval means the new image is not unused", async () => {
  for (const kind of ["registration", "run", "approval"] as const) {
    const x = fixture();
    try {
      if (kind === "registration") x.register(next[0],"retired");
      if (kind === "run") x.run(next[1],"succeeded");
      if (kind === "approval") x.approve(next[0]);
      await expect(x.check()).rejects.toThrow("customer_staging_image_next_used");
    } finally { x.db.close(); }
  }
});

test("unknown schema, malformed rows and D1 failure refuse without identifiers", async () => {
  const x = fixture();
  try {
    x.db.prepare("insert into schema_migrations values(85)").run();
    await expect(x.check()).rejects.toThrow("customer_staging_image_schema");
    x.db.prepare("delete from schema_migrations where version=85").run();
    x.db.prepare("insert into runs values(?,?,?,?)").run("bad",workspace,"succeeded","{");
    await expect(x.check()).rejects.toThrow("customer_staging_image_run_shape");
    x.db.prepare("delete from runs").run();
    x.db.prepare("insert into runs values(?,?,?,?)").run("primitive",workspace,"succeeded","42");
    await expect(x.check()).rejects.toThrow("customer_staging_image_run_shape");
    x.db.prepare("delete from runs").run();
    x.run(prior[0],"succeeded");
    x.db.prepare("update runs set run_json=json_remove(run_json,'$.finishedAt')").run();
    await expect(x.check()).rejects.toThrow("customer_staging_image_old_run");
    x.db.prepare("delete from runs").run();
    x.db.prepare("drop table customer_runner_registrations").run();
    await expect(x.check()).rejects.toThrow("customer_staging_image_read_failed");
    await expect(assertCustomerImageQuiescence(async () => { throw new Error("secret token"); },
      dbId,prior,next)).rejects.toThrow("customer_staging_image_read_failed");
  } finally { x.db.close(); }
});
