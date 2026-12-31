/** Optional provider-free Plan/Apply/Destroy proof for createConnectionRunner through
 * real isolated Docker containers. Set TMPDIR and TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE to a scratch directory and a local image digest.
 * It uses an already-present pinned image, makes no ports or network access,
 * and transfers plans and State through the Runner's own artifact HTTP API. */
import { readDockerRequest } from "../../deploy/node-postgres/src/docker-request-record.ts";
import type { ConnectionRunnerInvocation } from "../../core/domains/deploy-control/connection_runner.ts";
import { startRunnerRequest, type RunnerRequestObservation } from "../../deploy/node-postgres/src/runner-request-clock.ts";
import { PGliteSqlClient } from "../helpers/deploy-control/pglite_sql_client.ts";
import { claimConnectionLaunch, type LaunchApproval } from "../../deploy/node-postgres/src/connection-launch.ts";
import { dockerConnectionLauncher, localDockerCommand, type DockerRunnerTiming } from "../../deploy/node-postgres/src/docker-connection-runner.ts";
import { parseLocalRunnerImageIdentity } from "../../scripts/lib/runner-image-native-proof.ts";
import { createHash } from "node:crypto";
import { SqlOpenTofuControlStore } from "../../core/domains/deploy-control/store_sql.ts";
import { OpenTofuController, createConnectionRunner, type ConnectionRunnerHost } from "../../core/domains/deploy-control/mod.ts";
import type { ApplyRun, PlanRun, RunnerProfile } from "@takosumi/internal/deploy-control-api";
import type { OpenTofuApplyJob, OpenTofuPlanJob, OpenTofuRunner } from "../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import type { ProviderConnection } from "takosumi-contract/connections";

const OWNER = "proof-owner";
const CONNECTION = "proof-verified-connection";
const EXECUTOR = "proof.docker-runner";
const DESTROY_PLAN_ID = "connection-proof-destroy-plan";
const DESTROY_ID = "connection-proof-destroy";
const MAX_COMMAND_MS = 150_000;
type RecordValue = Record<string, unknown>;

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function run(args: string[], input?: string | Uint8Array, timeoutMs = MAX_COMMAND_MS): Promise<Uint8Array> {
  assert(args[0] === "docker", "expected Docker command");
  const child = Bun.spawn(["docker", "--host", "unix:///var/run/docker.sock", ...args.slice(1)], { stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined) {
    assert(child.stdin, "stdin pipe was not created");
    child.stdin.write(input);
    child.stdin.end();
  }
  const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited,
    ]);
    if (code !== 0) throw new Error(`${args[0]} exited ${code}: ${stderr.slice(-1200)}`);
    return new Uint8Array(stdout);
  } finally { clearTimeout(timeout); }
}

async function runText(args: string[], input?: string | Uint8Array, timeoutMs?: number) {
  return new TextDecoder().decode(await run(args, input, timeoutMs));
}

async function assertImage(image: string) {
  const line = (await runText(["docker", "image", "inspect", image, "--format", "{{.Id}}|{{.Config.User}}|{{json .Config.Entrypoint}}"])).trim();
  assert(line === `${image}|bun|["/app/runner/start.sh"]`, "pinned local image identity/runtime mismatch");
}

// Establish the bridge before starting the host clock. The guest only
// handles the request and response. It receives no timing or billing fields.
async function postThroughBridge(
  id: string, input: string, runId: string, action: RunnerRequestObservation["action"],
) {
  const js = [
    'console.log("ready");',
    'const i=JSON.parse(await Bun.stdin.text());',
    'const r=await fetch("http://127.0.0.1:8080"+i.path,{method:"POST",redirect:"error",headers:{"content-type":"application/json"},body:JSON.stringify(i.body)});',
    'console.log(JSON.stringify({status:r.status,body:await r.text()}));',
  ].join("\n");
  const child = Bun.spawn(["docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", id, "bun", "-e", js],
    { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.getReader();
  const timeout = setTimeout(() => child.kill("SIGKILL"), MAX_COMMAND_MS);
  let finish: ReturnType<typeof startRunnerRequest> | undefined;
  try {
    let header = "";
    const chunks: Buffer[] = [];
    let bytes = 0;
    let complete = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!finish) {
        assert(value.length <= 6, "invalid bridge handshake");
        header += Buffer.from(value).toString("ascii");
        assert("ready\n".startsWith(header), "invalid bridge handshake");
        if (header !== "ready\n") continue;
        finish = startRunnerRequest(runId, action);
        child.stdin.write(input);
        await child.stdin.end();
        continue;
      }
      bytes += value.length;
      assert(!complete && bytes <= 8 * 1024 * 1024, "unexpected response size");
      const delimiter = value.indexOf(10);
      if (delimiter >= 0) {
        assert(delimiter === value.length - 1, "unexpected response frame");
        finish("response");
        complete = true;
      }
      chunks.push(Buffer.from(value));
    }
    assert(await child.exited === 0 && complete, "incomplete bridge response");
    const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert(response && typeof response.status === "number" && typeof response.body === "string", "invalid response");
    return { status: response.status, body: response.body };
  } finally {
    finish?.("unknown");
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
  }
}

async function artifact(containerId: string, path: string, bytes?: Uint8Array): Promise<Uint8Array> {
  if (bytes === undefined) {
    const js = 'const r=await fetch(`http://127.0.0.1:8080${process.argv[1]}`); if(!r.ok) throw new Error(`GET ${r.status}`); await Bun.write(Bun.stdout,new Uint8Array(await r.arrayBuffer()));';
    return run(["docker", "exec", "-i", containerId, "bun", "-e", js, path]);
  }
  const js = 'const b=new Uint8Array(await new Response(Bun.stdin.stream()).arrayBuffer()); const r=await fetch(`http://127.0.0.1:8080${process.argv[1]}`,{method:"PUT",body:b}); if(!r.ok) throw new Error(`PUT ${r.status}`); console.log(await r.text());';
  return run(["docker", "exec", "-i", containerId, "bun", "-e", js, path], bytes);
}

async function restoreSource(containerId: string, runId: string) {
  const js = 'import {mkdir} from "node:fs/promises"; const path=process.argv[1]; await mkdir(path.slice(0,path.lastIndexOf("/")),{recursive:true}); await Bun.write(path,await Bun.stdin.text());';
  const source = [
    'terraform {', '  required_version = ">= 1.9.0"', '}',
    'locals { proof_value = "connection-backed-runner-ok" }',
    'output "proof_value" { value = local.proof_value }', '',
  ].join("\n");
  await run(["docker", "exec", "-i", containerId, "bun", "-e", js, `/tmp/takosumi-runs/${runId}/source/main.tf`], source);
}

async function ready(id: string) {
  const health = await localDockerCommand(["exec", id, "bun", "-e",
    'for(let i=0;i<60;i++){if((await fetch("http://127.0.0.1:8080/healthz").catch(()=>null))?.ok){console.log("ready");process.exit(0)}await Bun.sleep(250)}process.exit(1)']);
  assert(health === "ready", "isolated Runner did not become ready");
}

async function post(containerId: string, job: OpenTofuPlanJob | OpenTofuApplyJob): Promise<RecordValue> {
  const action = "applyRun" in job ? (job.applyRun.operation === "destroy" ? "destroy" : "apply") : "plan";
  const runId = "applyRun" in job ? job.applyRun.id : job.planRun.id;
  const response = await postThroughBridge(containerId, JSON.stringify({
    method: "POST", path: `/runs/${runId}`,
    body: {
      kind: "takosumi.opentofu-run@v1", action, runId,
      requestedAt: new Date().toISOString(), request: job,
    },
  }), runId, action);
  let failureCode: string | undefined;
  if (response.status !== 200) {
    try {
      const failure = JSON.parse(response.body) as RecordValue;
      if (typeof failure.errorCode === "string" && /^[a-z0-9_]{1,80}$/u.test(failure.errorCode)) {
        failureCode = failure.errorCode;
      }
    } catch { /* Keep the HTTP status without copying guest output. */ }
  }
  assert(response.status === 200, `${action} HTTP ${response.status} ${failureCode ?? "guest-error"}`);
  const body = JSON.parse(response.body) as RecordValue;
  assert(body.status === "succeeded", `${action} failed: ${String(body.status)} ${String(body.stderr ?? "").slice(0, 500)}`);
  return body;
}

type OperatorTrial = { billingSubjectId: string; workspaceId: string; planRunId: string; applyRunId: string };
function parseTrial(input: unknown): OperatorTrial {
  const keys = ["applyRunId", "billingSubjectId", "planRunId", "workspaceId"];
  assert(input && typeof input === "object" && Object.keys(input).sort().join() === keys.join() &&
    Object.values(input).every(value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)),
    "invalid local trial");
  const trial = input as OperatorTrial;
  assert(trial.planRunId !== trial.applyRunId && trial.planRunId !== DESTROY_PLAN_ID, "invalid trial runs");
  return trial;
}

async function main() {
  const args = process.argv.slice(2);
  assert(!args.length || (args.length === 1 && args[0] === "--operator-rehearsal"), "invalid proof mode");
  const trial = args.length ? parseTrial(JSON.parse(await Bun.stdin.text())) : undefined;
  const WORKSPACE = trial?.workspaceId ?? "proof-workspace";
  const PLAN_ID = trial?.planRunId ?? "connection-proof-plan";
  const APPLY_ID = trial?.applyRunId ?? "connection-proof-apply";
  const invocations: ConnectionRunnerInvocation[] = [];
  const image = process.env.TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE;
  assert(image && /^sha256:[a-f0-9]{64}$/.test(image), "set TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE to the pinned local sha256 image ID");
  const tempEnv = process.env.TMPDIR;
  assert(tempEnv, "set TMPDIR to a dedicated temporary directory on local storage");
  const client = await PGliteSqlClient.create();
  const timings: DockerRunnerTiming[] = [];
  const pending: string[] = [];
  let planBytes: Uint8Array | undefined;
  let planDigest: string | undefined;
  let state: Uint8Array | undefined;
  try {
    await assertImage(image);
    const localIdentity = await runText(["docker", "image", "inspect", image,
      "--format", '{"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"Descriptor":{{json .Descriptor}}}']);
    const top = JSON.parse(localIdentity) as { Id?: string; Os?: string; Architecture?: string;
      Descriptor?: { digest?: string; mediaType?: string } };
    assert(top.Id === image && top.Descriptor?.digest === image && top.Os === "linux" &&
      top.Architecture === "amd64", "pinned local image identity changed");
    const descriptor = top.Descriptor.mediaType === "application/vnd.oci.image.index.v1+json"
      ? parseLocalRunnerImageIdentity(await runText(["docker", "image", "inspect", "--platform", "linux/amd64", image,
        "--format", '{"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"Descriptor":{{json .Descriptor}}}']))
      : parseLocalRunnerImageIdentity(localIdentity);
    assert(descriptor.localImageId === descriptor.descriptorDigest,
      "pinned local platform manifest identity changed");
    const connection: ProviderConnection = {
      id: CONNECTION, ownerAccountId: OWNER, workspaceId: WORKSPACE, scope: "workspace",
      provider: "proof/local", providerSource: "registry.example/proof/local", displayName: "Local proof connection",
      status: "verified", materialization: "secret", envNames: [], createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z", verifiedAt: "2026-12-18T00:00:00.000Z",
      credentialVerification: { kind: "takosumi.credential-verification@v1", verifierId: "local-proof", capabilities: ["runner.oci.launch"] },
    };
    const target = { ...(trial ? { computeProvider: "operator" as const } : {}), connectionId: CONNECTION, ownerAccountId: OWNER, workspaceId: WORKSPACE, executorId: EXECUTOR, imageDigest: image };
    const owner = { capsuleId: "proof-capsule", ownerAccountId: OWNER, ownershipEpoch: 1, managementEpoch: 1, managementState: "active" as const, storageRoot: "apps/proof-capsule" };
    await client.query(`insert into takosumi_capsules
      (id, space_id, project_id, name, environment, source_id, install_config_id, status, installation_json,
       created_at, updated_at, owner_account_id, ownership_epoch, management_state, management_epoch)
      values ($1,$2,'proof-project','proof','preview','source','config','active','{}',1,1,$3,1,'active',1)`,
      [owner.capsuleId, WORKSPACE, OWNER]);
    const launch = dockerConnectionLauncher(client, async (id, invocation) => {
      await ready(id);
      const runId = invocation.runId;
      await restoreSource(id, runId);
      if (invocation.planRunId === DESTROY_PLAN_ID) {
        assert(state, "State artifact absent");
        const receipt = JSON.parse(new TextDecoder().decode(await artifact(id, `/runs/${runId}/artifacts/tfstate`, state)));
        assert(receipt.digest === `sha256:${createHash("sha256").update(state).digest("hex")}` &&
          receipt.sizeBytes === state.byteLength, "State transfer mismatch");
      }
      if (invocation.phase !== "plan") {
        assert(planBytes && planDigest, "Plan artifact is unavailable for transfer");
        const receiptText = new TextDecoder().decode(await artifact(id, `/runs/${runId}/artifacts/tfplan`, planBytes));
        const receipt = JSON.parse(receiptText) as { digest?: string; sizeBytes?: number };
        assert(receipt.digest === `sha256:${createHash("sha256").update(planBytes).digest("hex")}` && receipt.sizeBytes === planBytes.byteLength,
          "transferred Plan digest/size readback mismatch");
      }
      const executor: OpenTofuRunner = {
        customerOwnerAccountId: OWNER,
        plan: async (job) => {
          const result = await post(id, job);
          const artifactInfo = result.planArtifact as RecordValue | undefined;
          assert(typeof result.planDigest === "string" && artifactInfo?.kind === "runner-local", "Plan artifact receipt absent");
          assert(typeof artifactInfo.tofuVersion === "string" && /^\d+\.\d+\.\d+$/.test(artifactInfo.tofuVersion) &&
            typeof artifactInfo.tofuSha256 === "string" && /^sha256:[a-f0-9]{64}$/.test(artifactInfo.tofuSha256),
            "Reviewed Plan OpenTofu executable identity absent");
          const output = (result.plannedOutputs as RecordValue | undefined)?.proof_value as RecordValue | undefined;
          if (runId === PLAN_ID) assert(output?.value === "connection-backed-runner-ok", "Plan output projection mismatch");
          planDigest = result.planDigest;
          planBytes = await artifact(id, `/runs/${runId}/artifacts/tfplan`);
          assert(planBytes.byteLength > 0, "saved Plan was empty");
          assert(planDigest === `sha256:${createHash("sha256").update(planBytes).digest("hex")}`,
            "Plan digest does not match independently hashed artifact bytes");
          const ref = `runner-local://${runId}/tfplan`;
          assert(artifactInfo.ref === ref && artifactInfo.digest === planDigest &&
            artifactInfo.sizeBytes === planBytes.length, "Plan receipt does not match the saved artifact");
          return { planDigest, planArtifact: { kind: "runner-local", ref, digest: planDigest, sizeBytes: planBytes.length,
            tofuVersion: artifactInfo.tofuVersion, tofuSha256: artifactInfo.tofuSha256 } };
        },
        apply: async (job) => {
          const result = await post(id, job);
          const outputs = result.outputs as RecordValue | undefined;
          assert((outputs?.proof_value as RecordValue | undefined)?.value === "connection-backed-runner-ok", "Apply output mismatch");
          state = await artifact(id, `/runs/${runId}/artifacts/tfstate`);
          const applied = JSON.parse(new TextDecoder().decode(state));
          assert(applied.version === 4 && applied.lineage && applied.outputs?.proof_value?.value === "connection-backed-runner-ok",
            "Apply State mismatch");
          return { outputs: { proof_value: { value: "connection-backed-runner-ok" } },
            stateDigest: `sha256:${createHash("sha256").update(state).digest("hex")}` };
        },
        destroy: async (job) => {
          assert(state, "Apply State missing");
          const applied = JSON.parse(new TextDecoder().decode(state));
          await post(id, job);
          const bytes = await artifact(id, `/runs/${runId}/artifacts/tfstate`);
          const destroyed = JSON.parse(new TextDecoder().decode(bytes));
          assert(destroyed.version === 4 && destroyed.lineage === applied.lineage && destroyed.serial > applied.serial &&
            Object.keys(destroyed.outputs).length === 0 && destroyed.resources.length === 0, "Destroy State mismatch");
          return { stateDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
        },
      };
      return executor;
    }, localDockerCommand, (runId) => pending.push(runId), (event) => { timings.push(event); });
    const host: ConnectionRunnerHost<LaunchApproval> = {
      getConnection: async (id) => id === CONNECTION ? connection : undefined,
      getOwnership: async (id) => id === owner.capsuleId ? owner : undefined,
      canRunInWorkspace: async (account, workspace) => account === OWNER && workspace === WORKSPACE,
      authorize: async (invocation, control) => ({
        executionApproved: invocation.runId === control.runLease?.runId, spendingApproved: true,
        approvalId: crypto.randomUUID(), expiresAt: Date.now() + 120_000,
      }),
      withIsolatedRunner: async (invocation, control, dispatch, approval) => {
        await claimConnectionLaunch(client, invocation, control, approval);
        invocations.push(invocation);
        const result = await launch(invocation, control, dispatch, approval);
        const observed = timings.at(-1);
        assert(!pending.length && observed?.removed && observed.outcome === "confirmed" &&
          observed.runId === invocation.runId && observed.invocationDigest === await stableJsonDigest(invocation),
          "Docker launch or cleanup unconfirmed");
        await client.query(`update takosumi_runs set status='succeeded', lease_token=null,
          run_json=jsonb_set(run_json,'{status}','"succeeded"') where id=$1`, [invocation.runId]);
        return result;
      },
    };
    // Synthetic Run records only. Claim, lease checks, Docker dispatch and
    // retirement below use the Node launcher's real implementation.
    async function lease(run: PlanRun | ApplyRun, kind: string) {
      const leaseToken = crypto.randomUUID();
      // Historical funding evidence stays in the control store. Do not
      // forward the synthetic payer identity or approval in the guest job.
      const stored = trial && kind === "plan" ? {
        ...run, executionInputsDigest: await stableJsonDigest({ source, variables, profileId }),
        auditEvents: [{ id: "trial-policy", type: "plan.policy_evaluated", at: Date.now(), data: { billing: {
          identityVersion: 1, capsuleId: owner.capsuleId, payerAccountId: trial.billingSubjectId,
        } } }],
      } : run;
      await client.query(`insert into takosumi_runs
        (id,kind,space_id,installation_id,status,lease_token,heartbeat_at,created_at,run_json)
        values ($1,$2,$3,$4,'running',$5,$6::bigint,$6::bigint::text,$7)`,
        [run.id, kind, WORKSPACE, owner.capsuleId, leaseToken, Date.now(), JSON.stringify(stored)]);
      return { runId: run.id, leaseToken };
    }
    const { profileId, runner } = await createConnectionRunner(target, host);
    const identityArtifact = { digest: image as `sha256:${string}`, immutable: true } as const;
    const profile: RunnerProfile = {
      id: profileId, name: "Local Docker proof", substrate: "docker", executorId: EXECUTOR,
      lifecycle: { state: "active" }, availability: { state: "available" }, createdAt: Date.now(),
      stateBackend: { kind: "local", ref: "local-proof" }, allowedProviders: [], deniedProviders: [],
      executionEvidenceAuthority: { controllerArtifact: identityArtifact, runnerArtifact: identityArtifact, executorArtifact: identityArtifact },
      secretExposurePolicy: { providerCredentials: "runner-only", tenantWorkerOperatorSecrets: "forbidden" },
    };
    const source = { kind: "git", url: "https://proof.invalid/never-fetched.git", commit: "0123456789abcdef0123456789abcdef01234567" } as const;
    const policy = { status: "passed", reasons: [], checkedAt: Date.now() } as const;
    const variables = {};
    const identity = {
      createdBy: OWNER, capsuleId: owner.capsuleId, workspaceId: WORKSPACE,
      runnerProfileId: profileId, operation: "create", status: "running",
      createdAt: Date.now(), updatedAt: Date.now(), auditEvents: [],
    } as const;
    const planRun: PlanRun = {
      ...identity, id: PLAN_ID,
      source, sourceDigest: await stableJsonDigest(source),
      variablesDigest: await stableJsonDigest(variables), policy, policyDecisionDigest: await stableJsonDigest(policy),
      requiredProviders: [], requiredProviderRequirements: [], ownershipEpoch: 1, appManagementEpoch: 1,
      runnerAssignment: { runnerProfileId: profileId, executorId: EXECUTOR, selfManaged: !trial, connectionBacked: true },
    };
    const job = {
      planRun, runnerProfile: profile,
      generatedRoot: { files: {
        "versions.tf": 'terraform { required_version = ">= 1.9.0" }\n',
        "main.tf": 'module "example" { source = "./module" }\noutput "proof_value" { value = module.example.proof_value }\n',
      } },
      outputAllowlist: { proof_value: { from: "proof_value", type: "string" as const } },
    };
    const planResult = await runner.plan({ ...job, variables }, {
      runLease: await lease(planRun, "plan"),
    });
    assert(planBytes && planDigest === planResult.planDigest, "Plan artifact transfer evidence mismatch");
    const applyRun: ApplyRun = {
      ...identity, id: APPLY_ID, planRunId: PLAN_ID, stateBackend: profile.stateBackend,
      stateLock: { status: "not_required", backendRef: "local-proof" },
      expected: {
        planRunId: PLAN_ID, runnerProfileId: profileId, sourceDigest: planRun.sourceDigest,
        variablesDigest: planRun.variablesDigest, policyDecisionDigest: planRun.policyDecisionDigest,
        planDigest, planArtifactDigest: planResult.planArtifact.digest,
      },
    };
    const applyResult = await runner.apply({ ...job, applyRun, planArtifact: planResult.planArtifact }, {
      runLease: await lease(applyRun, "apply"),
    });
    const output = applyResult.outputs?.proof_value;
    assert(output?.value === "connection-backed-runner-ok", "connection-backed Apply did not complete");
    if (trial) {
      // Synthetic terminal Plan linkage, independent of the request records.
      await client.query(`update takosumi_runs set run_json=jsonb_set(run_json,
        '{appliedApplyRunId}',to_jsonb($2::text)) where id=$1`, [PLAN_ID,APPLY_ID]);
      // Only persisted evidence is allowed to leave the helper. Reopen the
      // database without any of the dispatch-time observer closures.
      const restored = await PGliteSqlClient.fromDataDirSnapshot(await client.snapshotDataDir());
      const windows: RunnerRequestObservation[] = [];
      try {
        const controller = new OpenTofuController({ store: new SqlOpenTofuControlStore({client: restored}) });
        const execution = await controller.readRunnerExecution({
          workspaceId: WORKSPACE, planRunId: PLAN_ID, applyRunId: APPLY_ID, phase: "settle",
        });
        assert(execution?.authorized && execution.funding === "official" &&
          execution.billingSubjectId === trial.billingSubjectId && execution.capsuleId === owner.capsuleId &&
          execution.runnerProfileId === profileId, "unconfirmed historical assignment");
        for (const [index, invocation] of invocations.entries()) {
          const saved = await readDockerRequest(restored, invocation);
          assert(saved && saved.attempt === timings[index]?.attempt &&
            saved.invocationDigest === timings[index]?.invocationDigest, "missing durable request");
          windows.push(saved.observation);
        }
      } finally { await restored.close(); }
      assert(runner.computeProvider === "operator" && windows?.length === 2 &&
        windows[0]?.runId === PLAN_ID && windows[1]?.runId === APPLY_ID &&
        windows[0].startedAt < windows[1].startedAt &&
        timings.length === 2 && applyResult.stateDigest, "missing operator proof");
      // The module only creates an output. No provider resources survive.
      console.log(JSON.stringify({
        kind: "takosumi.docker-runner-operator-trial@v3", imageDigest: image,
        descriptorDigest: descriptor.descriptorDigest, computeProvider: runner.computeProvider,
        profileId, network: "none", windows, timings, planDigest, stateDigest: applyResult.stateDigest,
      }));
      return;
    }
    const priorState = { generation: 1, stateRef: "proof-state", createdByRunId: APPLY_ID, digest: applyResult.stateDigest };
    const destroyPlan = { ...planRun, id: DESTROY_PLAN_ID, operation: "destroy" as const };
    const removal = await runner.plan({ ...job, priorState, planRun: destroyPlan, variables }, {
      runLease: await lease(destroyPlan, "destroy_plan"),
    });
    const destroyRun = { ...applyRun, id: DESTROY_ID, operation: "destroy" as const, planRunId: DESTROY_PLAN_ID,
      expected: { ...applyRun.expected, planRunId: DESTROY_PLAN_ID, planDigest: removal.planDigest,
        planArtifactDigest: removal.planArtifact.digest } };
    const destroyed = await runner.destroy!({ ...job, priorState, applyRun: destroyRun, planRun: destroyPlan, planArtifact: removal.planArtifact }, {
      runLease: await lease(destroyRun, "destroy_apply"),
    });
    assert(destroyed.stateDigest && applyResult.stateDigest, "State receipts missing");
    console.log(JSON.stringify({
      kind: "takosumi.docker-runner-compatibility@v1", imageDigest: image,
      descriptorDigest: descriptor.descriptorDigest, platform: "linux/amd64",
      job: "takosumi.opentofu-run@v1", network: "none",
      planDigest: planResult.planDigest, stateDigest: applyResult.stateDigest,
      destroyPlanDigest: removal.planDigest, destroyedStateDigest: destroyed.stateDigest,
    }, null, 2));
  } finally {
    try {
      if (pending.length) {
        // The synthetic module has no external effects. Only remove this
        // proof's exact, locally owned attempt, even after a lost reply.
        for (const runId of pending) {
          const { rows } = await client.query<{docker_attempt:string; invocation_digest:string}>(
            "select docker_attempt, invocation_digest from takosumi_connection_runner_launches where run_id=$1",[runId]);
          const row = rows[0];
          assert(row && /^[a-f0-9-]{36}$/.test(row.docker_attempt), "missing proof identity");
          const name = "takosumi-run-" + row.docker_attempt;
          const id = await localDockerCommand(["container","ls","-aq","--no-trunc","--filter","name=^/" + name + "$"]);
          if (!id) continue;
          assert(/^[0-9a-f]{64}$/.test(id), "ambiguous proof identity");
          const observed = await localDockerCommand(["container","inspect","--format",
            '{{.Name}}|{{.Image}}|{{index .Config.Labels "takosumi.runner.invocation"}}',id]);
          assert(observed === "/" + name + "|" + image + "|" + row.invocation_digest, "unexpected proof container");
          assert(await localDockerCommand(["container","rm","--force",id]) === id, "proof cleanup failed");
        }
      }
    } finally { await client.close(); }
  }
}

if (import.meta.main) await main();
