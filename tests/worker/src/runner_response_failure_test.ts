import { expect, test } from "bun:test";
import {
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
} from "../../../core/domains/deploy-control/errors.ts";
import {
  classifyRunnerResponseFailure,
  runnerErrorFromFailureEnvelope,
} from "../../../worker/src/runner_response_failure.ts";

test("an unproved runner rejection keeps its stable reason and no pre-dispatch claim", () => {
  const result = classifyRunnerResponseFailure({
    status: "failed", errorCode: "runner_rejected", retryable: false,
  }, "runner rejected after an unknown dispatch", 503, "plan");
  expect(result.kind).toBe("fallback");
  if (result.kind !== "fallback") throw new Error("expected fallback");
  const error = runnerErrorFromFailureEnvelope(result);
  expect(error).toBeInstanceOf(OpenTofuRunnerInfrastructureError);
  expect(error.reason).toBe("runner_rejected");
  expect(error.preDispatch).toBeUndefined();
});

test("known Plan diagnostic codes remain typed terminal errors", () => {
  const result = classifyRunnerResponseFailure({
    status: "failed", errorCode: "opentofu_plan_failed", detail: "plan could not run",
  }, "plan could not run", 500, "plan");
  expect(result.kind).toBe("typed");
  if (result.kind !== "typed") throw new Error("expected typed failure");
  expect(result.error).toBeInstanceOf(OpenTofuRunnerExecutionError);
  expect(result.error.reason).toBe("opentofu_plan_failed");
});

test("a known pre-dispatch refusal keeps its positive proof for safe retry", () => {
  const result = classifyRunnerResponseFailure({
    status: "failed", errorCode: "container_unavailable", retryable: true,
    preDispatch: true,
  }, "container unavailable", 503, "plan");
  expect(result.kind).toBe("typed");
  if (result.kind !== "typed") throw new Error("expected typed refusal");
  expect(result.error).toBeInstanceOf(OpenTofuRunnerInfrastructureError);
  expect((result.error as OpenTofuRunnerInfrastructureError).preDispatch).toBe(true);
});
