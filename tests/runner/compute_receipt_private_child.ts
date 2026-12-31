import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRunnerRequest } from "../../runner/entrypoint.ts";
import { workspaceForRun } from "../../runner/lib/artifacts.ts";
import {
  RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER,
  RUNNER_COMPUTE_DURATION_MS_HEADER,
  RUNNER_COMPUTE_PHASE_HEADER,
  RUNNER_COMPUTE_RUN_ID_HEADER,
} from "../../runner/lib/compute_receipt.ts";
import {
  initializeRunnerPrivateReceiptIsolation,
  RUNNER_PRIVATE_RECEIPT_ISOLATION_CAPABILITY,
} from "../../runner/lib/private_receipt_isolation.ts";

const authToken = Bun.env.TAKOSUMI_RUNNER_AUTH_TOKEN;
if (Bun.env.TAKOSUMI_RUNNER_PRIVATE_RECEIPTS !== "required" || !authToken) {
  throw new Error("private receipt fixture config unavailable");
}
await initializeRunnerPrivateReceiptIsolation();

const procProbe = Bun.spawnSync([
  process.execPath,
  "-e",
  `const fs = require("node:fs");
try { fs.readFileSync("/proc/" + process.env.TARGET_PID + "/environ"); process.stdout.write("readable"); }
catch (error) { process.stdout.write(error && ["EACCES", "EPERM"].includes(error.code) ? "blocked" : "unexpected"); }`,
], {
  env: { PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", TARGET_PID: String(process.pid) },
  stdout: "pipe",
  stderr: "pipe",
});
if (procProbe.exitCode !== 0 || procProbe.stdout.toString() !== "blocked") {
  throw new Error(`same-UID procfs probe was not blocked (${procProbe.stdout.toString()})`);
}
const health = await handleRunnerRequest(new Request("http://runner.local/healthz"));
const healthBody = await health.json() as { capabilities?: unknown };
if (health.status !== 200 || !Array.isArray(healthBody.capabilities) ||
  !healthBody.capabilities.includes(RUNNER_PRIVATE_RECEIPT_ISOLATION_CAPABILITY)) {
  throw new Error("private receipt isolation capability was not advertised");
}

const runId = `compute-receipt-${crypto.randomUUID()}`;
const workspace = workspaceForRun(runId);
const bin = await mkdtemp(join(tmpdir(), "takosumi-compute-receipt-"));
const oldPath = Bun.env.PATH;
const attemptNonce = "a".repeat(64);
try {
  await mkdir(workspace.sourceRoot, { recursive: true });
  await writeFile(join(workspace.sourceRoot, "main.tf"), "terraform {}\n");
  await writeFile(join(bin, "tofu"), `#!/usr/bin/env bash
set -euo pipefail
test -z "\${TAKOSUMI_RUNNER_AUTH_TOKEN+x}"
test -z "\${TAKOSUMI_RUNNER_PRIVATE_RECEIPTS+x}"
case "$1" in
  init) exit 0 ;;
  plan)
    out=""
    previous=""
    for arg in "$@"; do
      if [ "$previous" = "-out" ]; then out="$arg"; fi
      previous="$arg"
    done
    test -n "$out"
    printf 'fake-plan' > "$out"
    ;;
  show) printf '{"format_version":"1.2","resource_changes":[]}' ;;
  *) exit 2 ;;
esac
`);
  await chmod(join(bin, "tofu"), 0o755);
  Bun.env.PATH = `${bin}:${oldPath ?? "/usr/local/bin:/usr/bin:/bin"}`;
  const response = await handleRunnerRequest(
    new Request(`http://runner.local/runs/${encodeURIComponent(runId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${authToken}`,
        [RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER]: attemptNonce,
      },
      body: JSON.stringify({
        action: "plan",
        runId,
        request: {
          planRun: {
            source: {
              kind: "git",
              url: "https://git.example.test/repo.git",
              commit: "1".repeat(40),
            },
            requiredProviders: [],
          },
        },
      }),
    }),
  );
  const durationMs = response.headers.get(RUNNER_COMPUTE_DURATION_MS_HEADER);
  process.stdout.write(JSON.stringify({
    status: response.status,
    healthStatus: health.status,
    healthCapabilities: healthBody.capabilities,
    attemptNonce: response.headers.get(RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER),
    runId: response.headers.get(RUNNER_COMPUTE_RUN_ID_HEADER),
    phase: response.headers.get(RUNNER_COMPUTE_PHASE_HEADER),
    durationMs,
  }));
} finally {
  if (oldPath === undefined) delete Bun.env.PATH;
  else Bun.env.PATH = oldPath;
  await rm(workspace.root, { recursive: true, force: true });
  await rm(bin, { recursive: true, force: true });
}
