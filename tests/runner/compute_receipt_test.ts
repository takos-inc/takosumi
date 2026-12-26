import { expect, test } from "bun:test";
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
