import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER,
  RUNNER_COMPUTE_DURATION_MS_HEADER,
  RUNNER_COMPUTE_PHASE_HEADER,
  RUNNER_COMPUTE_RUN_ID_HEADER,
  runnerComputeAttemptNonce,
  runnerComputeReceiptHeaders,
} from "../../runner/lib/compute_receipt.ts";

const nonce = "a".repeat(64);

test("compute attempt nonce accepts only the opaque 32-byte lowercase hex shape", () => {
  expect(runnerComputeAttemptNonce(new Headers({
    [RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER]: nonce,
  }))).toBe(nonce);
  for (const invalid of ["", "too-short", `${nonce}0`, "A".repeat(64)]) {
    expect(runnerComputeAttemptNonce(new Headers({
      [RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER]: invalid,
    }))).toBeUndefined();
  }
});

test("receipt uses the exact owner protocol fields and an integer monotonic duration", () => {
  const headers = runnerComputeReceiptHeaders({
    attemptNonce: nonce,
    runId: "run_receipt_fixture",
    phase: "plan",
    durationMs: 3.99,
  });
  expect(headers && Object.fromEntries(headers.entries())).toEqual({
    [RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER]: nonce,
    [RUNNER_COMPUTE_DURATION_MS_HEADER]: "3",
    [RUNNER_COMPUTE_PHASE_HEADER]: "plan",
    [RUNNER_COMPUTE_RUN_ID_HEADER]: "run_receipt_fixture",
  });
});

test("receipt refuses malformed identities and skipped or invalid intervals", () => {
  for (const input of [
    { attemptNonce: "bad", runId: "run_receipt_fixture", phase: "plan" as const, durationMs: 2 },
    { attemptNonce: nonce, runId: "../other", phase: "plan" as const, durationMs: 2 },
    { attemptNonce: nonce, runId: "run_receipt_fixture", phase: "plan" as const, durationMs: -1 },
    { attemptNonce: nonce, runId: "run_receipt_fixture", phase: "plan" as const, durationMs: Number.NaN },
    { attemptNonce: nonce, runId: "run_receipt_fixture", phase: "plan" as const, durationMs: Number.POSITIVE_INFINITY },
  ]) {
    expect(runnerComputeReceiptHeaders(input)).toBeUndefined();
  }
});

test("private receipt mode hides Runner environment from same-UID command children", () => {
  // Root with CAP_SYS_PTRACE bypasses this procfs permission boundary; the
  // same test runs inside the non-root OCI Runner image as the release proof.
  if (process.platform !== "linux" || process.getuid?.() === 0) return;
  const authToken = "non-secret-private-receipt-auth-fixture";
  const result = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "compute_receipt_private_child.ts"),
  ], {
    env: {
      PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: Bun.env.HOME ?? "/root",
      TMPDIR: Bun.env.TMPDIR ?? "/root/dev/tmp",
      TAKOSUMI_RUNNER_PRIVATE_RECEIPTS: "required",
      TAKOSUMI_RUNNER_AUTH_TOKEN: authToken,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`private receipt OCI probe failed: ${result.stderr.toString()}`);
  }
  const receipt = JSON.parse(result.stdout.toString()) as Record<string, unknown>;
  expect(receipt).toMatchObject({
    status: 200,
    healthStatus: 200,
    attemptNonce: nonce,
    phase: "plan",
  });
  expect(receipt.healthCapabilities).toContain("takosumi.runner.private-receipt-isolation@v1");
  expect(typeof receipt.runId).toBe("string");
  expect(receipt.durationMs).toMatch(/^(0|[1-9][0-9]*)$/u);
  expect(result.stdout.toString()).not.toContain(authToken);
  expect(result.stderr.toString()).toBe("");
});
