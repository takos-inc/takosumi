import { afterEach, beforeEach, expect, test } from "bun:test";
import { handleRunnerRequestWithDependencies } from "../../runner/entrypoint.ts";
import { RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER } from "../../runner/lib/compute_receipt.ts";

const ENV_KEY = "TAKOSUMI_RUNNER_AUTH_TOKEN";
const PRIVATE_RECEIPT_ENV_KEY = "TAKOSUMI_RUNNER_PRIVATE_RECEIPTS";
const ORIGINAL_BUN_ENV = Bun.env[ENV_KEY];
const ORIGINAL_PROCESS_ENV = process.env[ENV_KEY];
const ORIGINAL_PRIVATE_RECEIPT_BUN_ENV = Bun.env[PRIVATE_RECEIPT_ENV_KEY];
const ORIGINAL_PRIVATE_RECEIPT_PROCESS_ENV = process.env[PRIVATE_RECEIPT_ENV_KEY];

beforeEach(() => {
  delete Bun.env[ENV_KEY];
  delete process.env[ENV_KEY];
  delete Bun.env[PRIVATE_RECEIPT_ENV_KEY];
  delete process.env[PRIVATE_RECEIPT_ENV_KEY];
});

afterEach(() => {
  if (ORIGINAL_BUN_ENV === undefined) delete Bun.env[ENV_KEY];
  else Bun.env[ENV_KEY] = ORIGINAL_BUN_ENV;
  if (ORIGINAL_PROCESS_ENV === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = ORIGINAL_PROCESS_ENV;
  if (ORIGINAL_PRIVATE_RECEIPT_BUN_ENV === undefined) delete Bun.env[PRIVATE_RECEIPT_ENV_KEY];
  else Bun.env[PRIVATE_RECEIPT_ENV_KEY] = ORIGINAL_PRIVATE_RECEIPT_BUN_ENV;
  if (ORIGINAL_PRIVATE_RECEIPT_PROCESS_ENV === undefined) delete process.env[PRIVATE_RECEIPT_ENV_KEY];
  else process.env[PRIVATE_RECEIPT_ENV_KEY] = ORIGINAL_PRIVATE_RECEIPT_PROCESS_ENV;
});

test("allows unauthenticated /healthz and /container/health when runner auth token is set", async () => {
  Bun.env[ENV_KEY] = "secret-runner-token-fixture";
  process.env[ENV_KEY] = "secret-runner-token-fixture";
  expect((await handleRunnerRequestWithDependencies(new Request("http://runner/healthz"))).status).toBe(200);
  expect((await handleRunnerRequestWithDependencies(new Request("http://runner/container/health"))).status).toBe(200);
});

test("rejects missing, malformed, and wrong bearer tokens with 401 no-store", async () => {
  Bun.env[ENV_KEY] = "secret-runner-token-fixture";
  process.env[ENV_KEY] = "secret-runner-token-fixture";
  for (const authHeader of [
    undefined,
    "",
    "Basic c2VjcmV0",
    "Bearer wrong-token",
    "Bearer secret-runner-token-fixtur",
    "Bearer secret-runner-token-fixture-extra",
  ]) {
    const headers = authHeader === undefined ? undefined : { authorization: authHeader };
    const response = await handleRunnerRequestWithDependencies(
      new Request("http://runner/runs/run_fixture/credentials", { method: "GET", headers }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "unauthorized" });
  }
  const nonceOnly = await handleRunnerRequestWithDependencies(
    new Request("http://runner/runs/run_fixture", {
      method: "POST",
      headers: { [RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER]: "a".repeat(64) },
      body: JSON.stringify({ action: "plan", runId: "run_fixture", request: {} }),
    }),
  );
  expect(nonceOnly.status).toBe(401);
  expect(nonceOnly.headers.get("cache-control")).toBe("no-store");
});

test("passes auth gate with matching Bearer token", async () => {
  Bun.env[ENV_KEY] = "secret-runner-token-fixture";
  process.env[ENV_KEY] = "secret-runner-token-fixture";
  const response = await handleRunnerRequestWithDependencies(
    new Request("http://runner/runs/run_fixture/credentials", {
      method: "GET",
      headers: { authorization: "Bearer secret-runner-token-fixture" },
    }),
  );
  // Route executes past auth (409 = no active credential refresh session).
  expect(response.status).toBe(409);
});

test("remains open when TAKOSUMI_RUNNER_AUTH_TOKEN is unset for local/DO mode", async () => {
  delete Bun.env[ENV_KEY];
  delete process.env[ENV_KEY];
  const response = await handleRunnerRequestWithDependencies(
    new Request("http://runner/runs/run_fixture/credentials", { method: "GET" }),
  );
  expect(response.status).toBe(409);
});

test("private receipt mode fails closed before listening or dispatch when isolation was not initialized", async () => {
  Bun.env[ENV_KEY] = "private-receipt-auth-fixture";
  process.env[ENV_KEY] = "private-receipt-auth-fixture";
  Bun.env[PRIVATE_RECEIPT_ENV_KEY] = "required";
  process.env[PRIVATE_RECEIPT_ENV_KEY] = "required";
  const response = await handleRunnerRequestWithDependencies(
    new Request("http://runner/healthz"),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    errorCode: "runner_private_receipt_isolation_unavailable",
  });
});
