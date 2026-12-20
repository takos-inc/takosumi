/** Optional provider-free Plan/Apply/Destroy proof for createConnectionRunner through
 * real isolated Docker containers. Set TMPDIR and TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE to a scratch directory and a local image digest.
 * It uses an already-present pinned image, makes no ports or network access,
 * and transfers plans and State through the Runner's own artifact HTTP API. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { parseLocalRunnerImageIdentity } from "./lib/runner-image-native-proof.ts";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { createConnectionRunner, type ConnectionRunnerHost } from "../core/domains/deploy-control/mod.ts";
import type { ApplyRun, PlanRun, RunnerProfile } from "@takosumi/internal/deploy-control-api";
import type { OpenTofuApplyJob, OpenTofuPlanJob, OpenTofuRunner } from "../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../core/shared/runtime/digest.ts";
import type { ProviderConnection } from "takosumi-contract/connections";

const OWNER = "proof-owner";
const CONNECTION = "proof-verified-connection";
const EXECUTOR = "proof.docker-runner";
const DESTROY_PLAN_ID = "connection-proof-destroy-plan";
const DESTROY_ID = "connection-proof-destroy";
const LABEL = "takosumi.connection-runner-proof";
const MAX_COMMAND_MS = 150_000;
type RecordValue = Record<string, unknown>;
class CustodyError extends Error {}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function run(args: string[], input?: string | Uint8Array, timeoutMs = MAX_COMMAND_MS): Promise<Uint8Array> {
  const child = Bun.spawn(args, { stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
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

async function http(containerId: string, input: RecordValue) {
  const js = [
    'const i=JSON.parse(await Bun.stdin.text());',
    'const startedAt=Date.now(); const start=performance.now();',
    'const r=await fetch(`http://127.0.0.1:8080${i.path}`,{method:i.method??"GET",headers:i.body===undefined?{}:{"content-type":"application/json"},body:i.body===undefined?undefined:JSON.stringify(i.body)});',
    'const durationMs=Math.ceil(performance.now()-start);',
    'console.log(JSON.stringify({status:r.status,body:await r.text(),startedAt,durationMs}));',
  ].join("\n");
  return JSON.parse(await runText(["docker", "exec", "-i", containerId, "bun", "-e", js], JSON.stringify(input))) as { status: number; body: string; startedAt: number; durationMs: number };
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

type OwnedContainer = { id: string; cidFile: string; label: string };
async function launch(tempRoot: string, label: string, image: string): Promise<OwnedContainer> {
  const cidFile = join(tempRoot, `container-${crypto.randomUUID()}.cid`);
  const name = `takosumi-connection-proof-${crypto.randomUUID().slice(0, 12)}`;
  try {
    await run([
      "docker", "run", "--pull=never", "--detach", "--name", name, "--cidfile", cidFile, "--label", `${LABEL}=${label}`,
      "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m", "--memory", "1g", "--cpus", "1",
      "--pids-limit", "128", "--env", "HOME=/tmp", image,
    ]);
  } catch (error) {
    let id = "";
    try { id = (await readFile(cidFile, "utf8")).trim(); } catch { /* no container ID was written */ }
    if (id && /^[0-9a-f]{64}$/.test(id)) {
      try {
        const observed = (await runText(["docker", "inspect", id, "--format", `{{.Id}}|{{index .Config.Labels "${LABEL}"}}`])).trim();
        assert(observed === `${id}|${label}`, "partial-start ownership mismatch");
        await run(["docker", "rm", "--force", id]);
        await rm(cidFile, { force: true });
      } catch (cleanupError) {
        throw new CustodyError(`Docker start failed; owned-container cleanup needs inspection, custody file retained at ${cidFile}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
    } else if (id) {
      throw new CustodyError(`Docker start failed; invalid container ID, custody file retained at ${cidFile}`);
    }
    throw error;
  }
  const id = (await readFile(cidFile, "utf8")).trim();
  assert(/^[0-9a-f]{64}$/.test(id), "Docker did not return an exact container ID");
  const owned = { id, cidFile, label };
  try {
    const observed = (await runText(["docker", "inspect", id, "--format", `{{.Id}}|{{index .Config.Labels "${LABEL}"}}`])).trim();
    assert(observed === `${id}|${label}`, "container ID/owner label mismatch");
    for (let i = 0; i < 60; i++) {
      if ((await http(id, { path: "/healthz" }).catch(() => undefined))?.status === 200) return owned;
      await Bun.sleep(500);
    }
    throw new Error("isolated Runner did not become ready");
  } catch (error) {
    await removeOwned(owned);
    throw error;
  }
}

async function removeOwned(container: OwnedContainer) {
  const observed = (await runText(["docker", "inspect", container.id, "--format", `{{.Id}}|{{index .Config.Labels "${LABEL}"}}`])).trim();
  assert(observed === `${container.id}|${container.label}`, "refusing cleanup: container ownership mismatch");
  await run(["docker", "rm", "--force", container.id]);
  await rm(container.cidFile, { force: true });
}

type Window = { runId: string; startedAt: number; durationMs: number };
async function post(containerId: string, job: OpenTofuPlanJob | OpenTofuApplyJob, windows?: Window[]): Promise<RecordValue> {
  const action = "applyRun" in job ? (job.applyRun.operation === "destroy" ? "destroy" : "apply") : "plan";
  const runId = "applyRun" in job ? job.applyRun.id : job.planRun.id;
  const before = Date.now();
  const response = await http(containerId, {
    method: "POST", path: `/runs/${runId}`,
    body: {
      kind: "takosumi.opentofu-run@v1", action, runId,
      requestedAt: new Date().toISOString(), request: job,
    },
  });
  assert(response.status === 200, `${action} HTTP ${response.status}`);
  const body = JSON.parse(response.body) as RecordValue;
  assert(body.status === "succeeded", `${action} failed: ${String(body.status)} ${String(body.stderr ?? "").slice(0, 500)}`);
  if (windows) {
    // A loopback client times the synthetic API request, not the entire
    // container lifetime. This is not a trusted provider measurement.
    const { startedAt, durationMs } = response;
    assert(Number.isSafeInteger(startedAt) && Number.isSafeInteger(durationMs) &&
      durationMs > 0 && startedAt >= before && startedAt + durationMs <= Date.now() + 1,
      "Runner request outside the host dispatch window");
    windows.push({ runId, startedAt, durationMs });
  }
  return body;
}

type OperatorTrial = { workspaceId: string; planRunId: string; applyRunId: string };
function parseTrial(input: unknown): OperatorTrial {
  const keys = ["applyRunId", "planRunId", "workspaceId"];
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
  const windows: Window[] | undefined = trial ? [] : undefined;
  const image = process.env.TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE;
  assert(image && /^sha256:[a-f0-9]{64}$/.test(image), "set TAKOSUMI_CONNECTION_RUNNER_PROOF_IMAGE to the pinned local sha256 image ID");
  const tempEnv = process.env.TMPDIR;
  assert(tempEnv, "set TMPDIR to a dedicated temporary directory on local storage");
  const tempBase = resolve(tempEnv);
  const tempRoot = await mkdtemp(join(tempBase, "takosumi-connection-runner-proof-"));
  const owned: OwnedContainer[] = [];
  let planBytes: Uint8Array | undefined;
  let planDigest: string | undefined;
  let state: Uint8Array | undefined;
  let failure: unknown;
  let preserveTempRoot = false;
  try {
    await assertImage(image);
    const descriptor = parseLocalRunnerImageIdentity(await runText(["docker", "image", "inspect", image,
      "--format", '{"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"Descriptor":{{json .Descriptor}}}']));
    assert(descriptor.localImageId === image, "image identity changed");
    const connection: ProviderConnection = {
      id: CONNECTION, ownerAccountId: OWNER, workspaceId: WORKSPACE, scope: "workspace",
      provider: "proof/local", providerSource: "registry.example/proof/local", displayName: "Local proof connection",
      status: "verified", materialization: "secret", envNames: [], createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z", verifiedAt: "2026-12-18T00:00:00.000Z",
      credentialVerification: { kind: "takosumi.credential-verification@v1", verifierId: "local-proof", capabilities: ["runner.oci.launch"] },
    };
    const target = { ...(trial ? { computeProvider: "operator" as const } : {}), connectionId: CONNECTION, ownerAccountId: OWNER, workspaceId: WORKSPACE, executorId: EXECUTOR, imageDigest: image };
    const owner = { capsuleId: "proof-capsule", ownerAccountId: OWNER, ownershipEpoch: 1, managementEpoch: 1, managementState: "active" as const, storageRoot: "apps/proof-capsule" };
    const host: ConnectionRunnerHost = {
      getConnection: async (id) => id === CONNECTION ? connection : undefined,
      getOwnership: async (id) => id === owner.capsuleId ? owner : undefined,
      canRunInWorkspace: async (account, workspace) => account === OWNER && workspace === WORKSPACE,
      authorize: async (invocation, control) => ({ executionApproved: invocation.runId === control.runLease?.runId, spendingApproved: true }),
      withIsolatedRunner: async (invocation, _control, dispatch) => {
        const label = `${crypto.randomUUID()}:${invocation.phase}`;
        const container = await launch(tempRoot, label, image);
        owned.push(container);
        try {
          const runId = invocation.runId;
          await restoreSource(container.id, runId);
          if (invocation.planRunId === DESTROY_PLAN_ID) {
            assert(state, "State artifact absent");
            const receipt = JSON.parse(new TextDecoder().decode(await artifact(container.id, `/runs/${runId}/artifacts/tfstate`, state)));
            assert(receipt.digest === `sha256:${createHash("sha256").update(state).digest("hex")}` &&
              receipt.sizeBytes === state.byteLength, "State transfer mismatch");
          }
          if (invocation.phase !== "plan") {
            assert(planBytes && planDigest, "Plan artifact is unavailable for transfer");
            const receiptText = new TextDecoder().decode(await artifact(container.id, `/runs/${runId}/artifacts/tfplan`, planBytes));
            const receipt = JSON.parse(receiptText) as { digest?: string; sizeBytes?: number };
            assert(receipt.digest === `sha256:${createHash("sha256").update(planBytes).digest("hex")}` && receipt.sizeBytes === planBytes.byteLength,
              "transferred Plan digest/size readback mismatch");
          }
          const executor: OpenTofuRunner = {
            customerOwnerAccountId: OWNER,
            plan: async (job) => {
              const result = await post(container.id, job, windows);
              const artifactInfo = result.planArtifact as RecordValue | undefined;
              assert(typeof result.planDigest === "string" && artifactInfo?.kind === "runner-local", "Plan artifact receipt absent");
              const output = (result.plannedOutputs as RecordValue | undefined)?.proof_value as RecordValue | undefined;
              if (runId === PLAN_ID) assert(output?.value === "connection-backed-runner-ok", "Plan output projection mismatch");
              planDigest = result.planDigest;
              planBytes = await artifact(container.id, `/runs/${runId}/artifacts/tfplan`);
              assert(planBytes.byteLength > 0, "saved Plan was empty");
              assert(planDigest === `sha256:${createHash("sha256").update(planBytes).digest("hex")}`,
                "Plan digest does not match independently hashed artifact bytes");
              const ref = `runner-local://${runId}/tfplan`;
              assert(artifactInfo.ref === ref && artifactInfo.digest === planDigest &&
                artifactInfo.sizeBytes === planBytes.length, "Plan receipt does not match the saved artifact");
              return { planDigest, planArtifact: { kind: "runner-local", ref, digest: planDigest, sizeBytes: planBytes.length } };
            },
            apply: async (job) => {
              const result = await post(container.id, job, windows);
              const outputs = result.outputs as RecordValue | undefined;
              assert((outputs?.proof_value as RecordValue | undefined)?.value === "connection-backed-runner-ok", "Apply output mismatch");
              state = await artifact(container.id, `/runs/${runId}/artifacts/tfstate`);
              const applied = JSON.parse(new TextDecoder().decode(state));
              assert(applied.version === 4 && applied.lineage && applied.outputs?.proof_value?.value === "connection-backed-runner-ok",
                "Apply State mismatch");
              return { outputs: { proof_value: { value: "connection-backed-runner-ok" } },
                stateDigest: `sha256:${createHash("sha256").update(state).digest("hex")}` };
            },
            destroy: async (job) => {
              assert(state, "Apply State missing");
              const applied = JSON.parse(new TextDecoder().decode(state));
              await post(container.id, job);
              const bytes = await artifact(container.id, `/runs/${runId}/artifacts/tfstate`);
              const destroyed = JSON.parse(new TextDecoder().decode(bytes));
              assert(destroyed.version === 4 && destroyed.lineage === applied.lineage && destroyed.serial > applied.serial &&
                Object.keys(destroyed.outputs).length === 0 && destroyed.resources.length === 0, "Destroy State mismatch");
              return { stateDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
            },
          };
          return await dispatch(executor, {
            runId: invocation.runId, profileId: invocation.profileId, imageDigest: image, isolation: "single-run",
          });
        } finally {
          await removeOwned(container);
          owned.splice(owned.findIndex((item) => item.id === container.id), 1);
        }
      },
    };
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
      ...identity, id: PLAN_ID, source, sourceDigest: await stableJsonDigest(source),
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
      runLease: { runId: PLAN_ID, leaseToken: "local-proof-plan-lease" },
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
      runLease: { runId: APPLY_ID, leaseToken: "local-proof-apply-lease" },
    });
    const output = applyResult.outputs?.proof_value;
    assert(output?.value === "connection-backed-runner-ok", "connection-backed Apply did not complete");
    if (trial) {
      assert(runner.computeProvider === "operator" && windows?.length === 2 &&
        windows[0]?.runId === PLAN_ID && windows[1]?.runId === APPLY_ID &&
        windows[0].startedAt + windows[0].durationMs <= windows[1].startedAt &&
        owned.length === 0 && applyResult.stateDigest, "missing operator proof");
      // The module only creates an output. No provider resources survive.
      console.log(JSON.stringify({
        kind: "takosumi.docker-runner-operator-trial@v1", imageDigest: image,
        descriptorDigest: descriptor.descriptorDigest, computeProvider: runner.computeProvider,
        profileId, network: "none", windows, planDigest, stateDigest: applyResult.stateDigest,
      }));
      return;
    }
    const priorState = { generation: 1, stateRef: "proof-state", createdByRunId: APPLY_ID, digest: applyResult.stateDigest };
    const destroyPlan = { ...planRun, id: DESTROY_PLAN_ID, operation: "destroy" as const };
    const removal = await runner.plan({ ...job, priorState, planRun: destroyPlan, variables }, {
      runLease: { runId: DESTROY_PLAN_ID, leaseToken: "local-proof-destroy-plan-lease" },
    });
    const destroyRun = { ...applyRun, id: DESTROY_ID, operation: "destroy" as const, planRunId: DESTROY_PLAN_ID,
      expected: { ...applyRun.expected, planRunId: DESTROY_PLAN_ID, planDigest: removal.planDigest,
        planArtifactDigest: removal.planArtifact.digest } };
    const destroyed = await runner.destroy!({ ...job, priorState, applyRun: destroyRun, planRun: destroyPlan, planArtifact: removal.planArtifact }, {
      runLease: { runId: DESTROY_ID, leaseToken: "local-proof-destroy-lease" },
    });
    assert(destroyed.stateDigest && applyResult.stateDigest, "State receipts missing");
    console.log(JSON.stringify({
      kind: "takosumi.docker-runner-compatibility@v1", imageDigest: image,
      descriptorDigest: descriptor.descriptorDigest, platform: "linux/amd64",
      job: "takosumi.opentofu-run@v1", network: "none",
      planDigest: planResult.planDigest, stateDigest: applyResult.stateDigest,
      destroyPlanDigest: removal.planDigest, destroyedStateDigest: destroyed.stateDigest,
    }, null, 2));
  } catch (error) {
    failure = error;
    preserveTempRoot = error instanceof CustodyError;
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    for (const container of [...owned].reverse()) {
      try { await removeOwned(container); }
      catch (error) { cleanupErrors.push(error instanceof Error ? error.message : String(error)); }
    }
    if (cleanupErrors.length) preserveTempRoot = true;
    if (!preserveTempRoot) {
      try { await rm(tempRoot, { recursive: true, force: true }); }
      catch (error) { cleanupErrors.push(error instanceof Error ? error.message : String(error)); }
    }
    if (cleanupErrors.length) {
      console.error(`CLEANUP FAILURE: ${cleanupErrors.join("; ")}; custody retained at ${tempRoot}`);
      if (!failure) throw new Error("owned Docker proof cleanup failed");
    }
    if (preserveTempRoot && !cleanupErrors.length) console.error(`CUSTODY RETAINED: ${tempRoot}`);
  }
}

if (import.meta.main) await main();
