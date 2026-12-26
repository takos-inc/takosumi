import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { handleRunnerRequest } from "../../runner/entrypoint.ts";
import { workspaceForRun } from "../../runner/lib/artifacts.ts";
import { RunnerPhaseTimer } from "../../runner/lib/timing.ts";
import {
  RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER,
  RUNNER_COMPUTE_DURATION_MS_HEADER,
  RUNNER_COMPUTE_PHASE_HEADER,
  RUNNER_COMPUTE_RUN_ID_HEADER,
} from "../../runner/lib/compute_receipt.ts";

test("provider scan policy phase is measured once and records failures", async () => {
  const timer = new RunnerPhaseTimer();
  const failure = new Error("provider policy rejected the request");
  let observed: unknown;
  try {
    await timer.measure("provider_scan_policy", async () => {
      throw failure;
    });
  } catch (error) {
    observed = error;
  }

  expect(observed).toBe(failure);
  expect(timer.json()).toHaveLength(1);
  expect(timer.json()[0]).toMatchObject({ phase: "provider_scan_policy" });
  expect(timer.json()[0]?.durationMs).toBeGreaterThanOrEqual(0);
});

test("Plan reports sourceBuild separately from OpenTofu init and plan", async () => {
  const runId = `source-build-timing-${crypto.randomUUID()}`;
  const workspace = workspaceForRun(runId);
  const bin = await mkdtemp(join(tmpdir(), "takosumi-source-build-timing-"));
  const oldPath = Bun.env.PATH;
  const oldAuth = Bun.env.TAKOSUMI_RUNNER_AUTH_TOKEN;
  try {
    await mkdir(workspace.sourceRoot, { recursive: true });
    await writeFile(join(workspace.sourceRoot, "main.tf"), "terraform {}\n");
    await writeFile(
      join(bin, "tofu"),
      `#!/usr/bin/env bash
set -euo pipefail
test -z "\${TAKOSUMI_RUNNER_AUTH_TOKEN+x}"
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
`,
    );
    await chmod(join(bin, "tofu"), 0o755);
    Bun.env.PATH = `${bin}:${oldPath ?? "/usr/bin:/bin"}`;
    const authToken = "runner-auth-fixture-token";
    const attemptNonce = "a".repeat(64);
    Bun.env.TAKOSUMI_RUNNER_AUTH_TOKEN = authToken;

    const response = await handleRunnerRequest(
      new Request(`https://runner.internal/runs/${encodeURIComponent(runId)}`, {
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
            sourceBuild: {
              commands: [
                {
                  argv: [
                    process.execPath,
                    "-e",
                    "await Bun.write('build.marker', 'ready')",
                  ],
                },
              ],
              outputs: ["build.marker"],
            },
          },
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get(RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER)).toBe(attemptNonce);
    expect(response.headers.get(RUNNER_COMPUTE_RUN_ID_HEADER)).toBe(runId);
    expect(response.headers.get(RUNNER_COMPUTE_PHASE_HEADER)).toBe("plan");
    expect(response.headers.get(RUNNER_COMPUTE_DURATION_MS_HEADER)).toMatch(/^(0|[1-9][0-9]*)$/u);
    const body = await response.json();
    expect(body.status).toBe("succeeded");
    const phases = body.phaseTimings.map((timing: { phase: string }) =>
      timing.phase
    );
    expect(phases).toEqual(
      expect.arrayContaining([
        "source_build",
        "provider_scan_policy",
        "tofu_init",
        "tofu_plan",
      ]),
    );
    expect(phases.filter((phase: string) => phase === "provider_scan_policy"))
      .toHaveLength(1);
  } finally {
    if (oldPath === undefined) delete Bun.env.PATH;
    else Bun.env.PATH = oldPath;
    if (oldAuth === undefined) delete Bun.env.TAKOSUMI_RUNNER_AUTH_TOKEN;
    else Bun.env.TAKOSUMI_RUNNER_AUTH_TOKEN = oldAuth;
    await rm(workspace.root, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});
