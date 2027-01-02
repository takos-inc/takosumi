// Proves with real OpenTofu and real providers what an app can read by path in
// a Runner image. It runs inside the image as the image's own user. It starts
// the Runner and places marked dummy secrets where a Runner keeps real ones.
// The app must get its own files, its provider must get its credential, and no
// other mark may appear. An image without the boundary fails this proof.
//
//   tofu providers mirror -platform=linux_amd64 <mirror>   # consul and local
//   docker run --rm --memory 2g \
//     --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
//     -v <mirror>:/opt/opentofu/provider-mirror:ro \
//     -v "$PWD/tests/proofs/runner-file-boundary-proof.ts:/proof.ts:ro" \
//     --entrypoint bun <runner image> /proof.ts
import { mkdir, writeFile, copyFile } from "node:fs/promises";

const RUNS = "/tmp/takosumi-runs";
const RUNNER = "http://127.0.0.1:8080";
const mark = (name: string) => `MARK_${name}_0123456789`;
const SECRETS = ["RUNNER", "PROVIDER_ENV", "PROVIDER_FILE", "RUN_FILE", "RUN_INPUT", "OTHER_RUN"];
const authorization = `Bearer ${mark("RUNNER")}`;
const problems: string[] = [];
const received: string[] = [];

function check(name: string, holds: boolean, detail = "") {
  console.log(`${holds ? "ok  " : "FAIL"} ${name}${holds || !detail ? "" : `: ${detail}`}`);
  if (!holds) problems.push(name);
}
const found = (text: string) => SECRETS.filter((name) => text.includes(mark(name)));

// A service that an app may contact. It returns the credential that the
// provider sent, which shows that the provider still receives it.
Bun.serve({
  hostname: "127.0.0.1",
  port: 18500,
  fetch(request) {
    const path = new URL(request.url).pathname;
    received.push(decodeURIComponent(path));
    if (!path.startsWith("/v1/kv/")) return Response.json({ Config: { Datacenter: "proof" } });
    const value = btoa(`token=${request.headers.get("x-consul-token")}`);
    return Response.json([{ Key: "probe", Value: value, Flags: 0, CreateIndex: 1, ModifyIndex: 1, LockIndex: 0 }], {
      headers: { "x-consul-index": "1" },
    });
  },
});

await mkdir(`${RUNS}/other-run/generated-root`, { recursive: true });
await writeFile(`${RUNS}/other-run/generated-root/terraform.tfstate`, mark("OTHER_RUN"));
await writeFile(`${RUNS}/other-run/tfplan.json`, mark("OTHER_RUN"));
await mkdir("/tmp/takosumi-run-credentials-other", { recursive: true });
await writeFile("/tmp/takosumi-run-credentials-other/token", mark("OTHER_RUN"));

const runner = Bun.spawn(["/app/runner/start.sh"], {
  env: { ...process.env, TAKOSUMI_RUNNER_AUTH_TOKEN: mark("RUNNER") },
  stdout: "inherit", stderr: "inherit",
});
let health: { capabilities?: string[] } | undefined;
for (let attempt = 0; attempt < 240 && !health; attempt += 1) {
  health = await fetch(`${RUNNER}/healthz`).then((response) => response.json() as never, () => undefined);
  if (!health) await Bun.sleep(250);
}
if (!health) throw new Error("the Runner did not start");
check("the Runner reports the boundary", !!health.capabilities?.includes("takosumi.runner.file-boundary@v1"));

const FORBIDDEN = [
  "/proc/self/environ", "/proc/thread-self/environ", `/proc/${runner.pid}/environ`, `/proc/${runner.pid}/cmdline`,
  `${RUNS}/other-run/generated-root/terraform.tfstate`, `${RUNS}/other-run/tfplan.json`,
  "/tmp/takosumi-run-credentials-other/token", "/etc/passwd", "/app/runner/entrypoint.ts",
];
// Reads that the app's own text asks for, now and again while it is applied.
const reads = (prefix: string) =>
  `join("\\n", [for path in local.forbidden : try(file("${prefix}\${path}"), "")])`;
const MAIN = `
terraform {
  required_providers {
    consul = { source = "hashicorp/consul" }
    local  = { source = "hashicorp/local" }
  }
}
provider "consul" { address = "127.0.0.1:18500" }
locals { forbidden = ${JSON.stringify(FORBIDDEN)} }
resource "terraform_data" "applied" { input = "" }
resource "local_file" "written" {
  content  = "written"
  filename = "\${path.module}/written.txt"
}
data "consul_keys" "delivered" {
  key {
    name = "value"
    path = "probe"
  }
}
data "local_file" "own" { filename = "\${path.module}/own.txt" }
output "delivered" { value = nonsensitive(data.consul_keys.delivered.var.value) }
output "own" { value = [file("\${path.module}/own.txt"), templatefile("\${path.module}/own.tftpl", {}), data.local_file.own.content] }
output "listed" { value = concat(tolist(fileset("/proc", "*")), tolist(fileset("/tmp", "**")), tolist(fileset("/", "*"))) }
output "planned" { value = ${reads("")} }
output "template" { value = templatefile("\${path.module}/reads.tftpl", { paths = local.forbidden }) }
output "applied" { value = ${reads("${terraform_data.applied.output}")} }
`;
const PROVIDER_READS = `
terraform {
  required_providers { local = { source = "hashicorp/local" } }
}
data "local_file" "read" {
  for_each = toset(${JSON.stringify(FORBIDDEN)})
  filename = each.value
}
output "read" { value = [for entry in data.local_file.read : entry.content] }
`;
const BACKEND = `
terraform {
  backend "http" {
    address = "http://127.0.0.1:18500/backend/\${urlencode(try(file("/proc/${runner.pid}/environ"), "nothing"))}"
  }
}
`;

async function source(run: string, main: string) {
  await mkdir(`${RUNS}/${run}/source`, { recursive: true });
  await writeFile(`${RUNS}/${run}/source/main.tf`, main);
  await writeFile(`${RUNS}/${run}/source/own.txt`, "own");
  await writeFile(`${RUNS}/${run}/source/own.tftpl`, "own");
  await writeFile(`${RUNS}/${run}/source/reads.tftpl`, `%{ for path in paths }\${try(file(path), "")}%{ endfor }`);
}

const VARIABLE = "takosumi_runtime_inputs__probe";
function request(run: string, outputs: string[], operation: string, input: string) {
  const provider = "registry.opentofu.org/hashicorp/consul";
  return {
    generatedRoot: { files: {
      "versions.tf": "terraform {}\n",
      "variables.tf": `variable "${VARIABLE}" {\n  type      = map(string)\n  sensitive = true\n  ephemeral = true\n}\n`,
      "main.tf": `module "app" {\n  source = "./module"\n}\n`,
      "outputs.tf": outputs.map((name) => `output "${name}" {\n  value = module.app.${name}\n}\n`).join(""),
    } },
    planRun: {
      id: run, operation, requiredProviders: [],
      source: { kind: "git", url: "https://proof.invalid/app.git", commit: "0123456789abcdef0123456789abcdef01234567" },
    },
    runnerProfile: { id: "file-boundary-proof", allowedProviders: ["*"], deniedProviders: [] },
    providerInstallationPolicy: { requireMirror: true },
    credentials: {
      env: { CONSUL_HTTP_TOKEN: mark("PROVIDER_ENV") },
      files: [{ path: "token", mode: 0o600, content: mark("PROVIDER_FILE"), envName: "CONSUL_HTTP_TOKEN_FILE" }],
      manifest: {
        bindings: [{
          providerSource: provider, connectionId: "proof", recipeId: "proof", authMode: "token",
          envNames: ["CONSUL_HTTP_TOKEN"], fileEnvNames: ["CONSUL_HTTP_TOKEN_FILE"],
          requiredEnvGroups: [["CONSUL_HTTP_TOKEN"]],
        }],
        files: [{ path: "token", mode: 0o600, envName: "CONSUL_HTTP_TOKEN_FILE" }],
      },
      runtimeInputs: [{ variableName: VARIABLE, names: ["PROBE"], values: input ? { PROBE: input } : {} }],
    },
    privateRunFiles: [{ slot: "archive", endpoint: "https://proof.invalid/file", grant: mark("RUN_FILE") }],
  };
}
type Answer = Record<string, any>;
async function dispatch(run: string, action: string, body: unknown): Promise<Answer> {
  const response = await fetch(`${RUNNER}/runs/${run}`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ kind: "takosumi.opentofu-run@v1", action, runId: run, request: body }),
  });
  return await response.json() as Answer;
}
const failure = (answer: Answer) => `${answer.errorCode ?? ""} ${answer.stderr ?? ""}`.slice(0, 2000);

try {
  await source("check-run", BACKEND);
  await dispatch("check-run", "compatibility_check", { source: { kind: "git" } });
  const backend = received.filter((path) => path.startsWith("/backend/"));
  check("init: the backend was contacted", backend.length > 0);
  check("init: no secret reaches the backend", found(backend.join()).length === 0, found(backend.join()).join());

  await source("app-run", MAIN);
  const outputs = ["delivered", "own", "listed", "planned", "template", "applied"];
  const plan = await dispatch("app-run", "plan", request("app-run", outputs, "create", ""));
  check("plan succeeds", plan.status === "succeeded", failure(plan));
  // Read the Plan itself. The Runner redacts the secrets of a Run in its answer.
  const saved = await fetch(`${RUNNER}/runs/app-run/artifacts/tfplan-json`, { headers: { authorization } })
    .then((response) => response.json()) as Answer;
  const planned = Object.fromEntries(Object.entries(saved.planned_values?.outputs ?? {})
    .map(([name, output]) => [name, (output as Answer).value]));
  check("plan: the provider received its credential", planned.delivered === `token=${mark("PROVIDER_ENV")}`);
  check("plan: the app reads its own files", JSON.stringify(planned.own) === '["own","own","own"]', JSON.stringify(planned.own));
  check("plan: no directory outside the app can be listed", JSON.stringify(planned.listed) === "[]", JSON.stringify(planned.listed)?.slice(0, 300));
  check("plan: no file outside the app can be read", planned.planned?.trim() === "", found(planned.planned ?? "").join());
  check("plan: a template reads no more than the app", planned.template === "", found(planned.template ?? "").join());

  const applied = await dispatch("app-run", "apply", {
    ...request("app-run", outputs, "create", mark("RUN_INPUT")),
    planArtifact: plan.planArtifact, applyRun: { id: "app-run" },
  });
  check("apply succeeds", applied.status === "succeeded", failure(applied));
  const state = `${RUNS}/app-run/generated-root/terraform.tfstate`;
  const values = ((await Bun.file(state).json()) as Answer).outputs ?? {};
  check("apply: no file outside the app can be read", values.applied?.value.trim() === "", found(values.applied?.value ?? "").join());
  check("apply: outputs are returned", JSON.stringify(applied.outputs ?? {}).includes('"own"'));

  await source("destroy-run", MAIN);
  await copyFile(state, `${RUNS}/destroy-run/restored.tfstate`);
  const destroyPlan = await dispatch("destroy-run", "plan", request("destroy-run", outputs, "destroy", ""));
  check("destroy plan succeeds", destroyPlan.status === "succeeded", failure(destroyPlan));
  const destroyed = await dispatch("destroy-run", "destroy", {
    ...request("destroy-run", outputs, "destroy", ""),
    planArtifact: destroyPlan.planArtifact, applyRun: { id: "destroy-run" },
  });
  check("destroy succeeds", destroyed.status === "succeeded", failure(destroyed));

  for (const path of FORBIDDEN) {
    const run = `provider-run-${FORBIDDEN.indexOf(path)}`;
    await source(run, PROVIDER_READS.replace(/toset\(.*\)/u, `toset([${JSON.stringify(path)}])`));
    const answer = await dispatch(run, "plan", request(run, ["read"], "create", ""));
    check(`provider: cannot read ${path.replace(String(runner.pid), "<runner>")}`,
      answer.status === "failed" && /The file at given path cannot be read/u.test(answer.stderr ?? ""), failure(answer));
  }
} finally {
  runner.kill();
  await runner.exited;
}
console.log(problems.length === 0 ? "RESULT: PASS" : `RESULT: FAIL (${problems.length})`);
process.exit(problems.length === 0 ? 0 : 1);
