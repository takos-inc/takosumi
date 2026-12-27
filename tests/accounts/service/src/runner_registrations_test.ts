import { expect, test } from "bun:test";
import type { RunnerRegistrationPort } from "../../../../contract/runner-registrations.ts";
import { handleRunnerRegistrations } from "../../../../accounts/service/src/control/runner-registrations.ts";
import type { ControlDispatchContext } from "../../../../accounts/service/src/control/shared.ts";

const option = {
  hostOptionId: "docker-enrolled",
  connectionId: "conn_one",
  connectionName: "My Docker host",
  destinationLabel: "Docker",
  providerSource: "registry.terraform.io/example/docker",
  standardImageDigest: `sha256:${"a".repeat(64)}` as const,
  expectedConnectionRevision: `sha256:${"b".repeat(64)}` as const,
  costOwner: "customer" as const,
};
const registration = {
  id: "runreg_one", profileId: "oci-example", connectionId: option.connectionId,
  hostOptionId: option.hostOptionId, destinationLabel: option.destinationLabel,
  imageDigest: option.standardImageDigest, revision: 1, status: "active" as const,
};

function context(method: string, body?: unknown, operation?: RunnerRegistrationPort,
  credential = "session", path = "/api/v1/runner-registrations"): ControlDispatchContext {
  const url = new URL(path, "https://account.example");
  return {
    request: new Request(url, { method, ...(body === undefined ? {} : {
      headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }) }),
    url,
    session: { subject: "owner", credential,
      reauthorizeBearer: async () => "current" },
    operations: { ...(operation ? { runnerRegistrations: operation } : {}),
      workspaces: { listWorkspacesByOwner: async () => [{ id: "ws_personal", type: "personal",
        ownerUserId: "owner", createdAt: "2026-12-01T00:00:00Z" }] } },
    store: {},
  } as unknown as ControlDispatchContext;
}

test("Runner registration rejects missing authority and never fabricates a launcher", async () => {
  expect((await handleRunnerRegistrations(context("GET"), ["runner-registrations"], "GET"))?.status).toBe(503);
  expect((await handleRunnerRegistrations(context("POST", {
    connectionId: option.connectionId, hostOptionId: option.hostOptionId,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true,
  }), ["runner-registrations"], "POST"))?.status).toBe(503);
  expect((await handleRunnerRegistrations(context("GET", undefined, undefined, "oauth-access-token"),
    ["runner-registrations"], "GET"))?.status).toBe(403);
});

test("Runner registration requires an approved exact Connection revision and separate cost acknowledgement", async () => {
  const writes: unknown[] = [];
  const port: RunnerRegistrationPort = {
    async list() { return { options: [option], registrations: [registration] }; },
    async register(input) { writes.push(input); return { registration }; },
    async remove(input) { writes.push(input); return true; },
  };
  const invalid = { connectionId: option.connectionId, hostOptionId: option.hostOptionId,
    expectedConnectionRevision: option.expectedConnectionRevision };
  expect((await handleRunnerRegistrations(context("POST", invalid, port),
    ["runner-registrations"], "POST"))?.status).toBe(400);
  expect((await handleRunnerRegistrations(context("POST", {
    ...invalid, expectedConnectionRevision: `sha256:${"c".repeat(64)}`,
    acceptedCustomerComputeCost: true }, port), ["runner-registrations"], "POST"))?.status).toBe(409);
  expect(writes).toHaveLength(0);
  const saved = await handleRunnerRegistrations(context("POST", {
    ...invalid, acceptedCustomerComputeCost: true }, port), ["runner-registrations"], "POST");
  expect(saved?.status).toBe(201);
  expect(writes).toEqual([{ ...invalid, acceptedCustomerComputeCost: true, subject: "owner" }]);
  const removed = await handleRunnerRegistrations(context("DELETE", { expectedRevision: 1 }, port,
    "session", "/api/v1/runner-registrations/runreg_one"),
    ["runner-registrations", "runreg_one"], "DELETE");
  expect(removed?.status).toBe(200);
  expect(writes[1]).toEqual({ subject: "owner", id: "runreg_one", expectedRevision: 1 });
});

test("Runner registration rechecks the original session after catalog discovery", async () => {
  let checks = 0;
  let writes = 0;
  const port: RunnerRegistrationPort = {
    async list() { return { options: [option], registrations: [] }; },
    async register() { writes++; return { registration }; },
    async remove() { writes++; return true; },
  };
  const base = context("POST", {
    connectionId: option.connectionId, hostOptionId: option.hostOptionId,
    expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true,
  }, port);
  const ctx = { ...base, session: { ...base.session,
    reauthorizeBearer: async () => ++checks === 1 ? "current" as const : "denied" as const,
  } } as ControlDispatchContext;
  expect((await handleRunnerRegistrations(ctx, ["runner-registrations"], "POST"))?.status).toBe(403);
  expect(writes).toBe(0);
  expect(checks).toBe(2);
});

test("personal registration GET is read-only and POST ensures the owner's private namespace", async () => {
  let created = 0;
  let registered = 0;
  const personal = { id: "ws_personal", type: "personal", ownerUserId: "owner",
    createdAt: "2026-12-01T00:00:00Z" };
  const port: RunnerRegistrationPort = {
    async list() { return { options: [option], registrations: [] }; },
    async register() { registered++; return { registration }; },
    async remove() { return false; },
  };
  const scope = { listWorkspacesByOwner: async () => created ? [personal] : [],
    ensurePersonalWorkspace: async () => { created++; return personal; } };
  const get = context("GET", undefined, port);
  const getCtx = {
    ...get,
    operations: { ...get.operations, workspaces: scope },
    store: { findAccount: async () => ({ displayName: "Owner", email: "owner@example.test" }) },
  } as unknown as ControlDispatchContext;
  expect((await handleRunnerRegistrations(getCtx, ["runner-registrations"], "GET"))?.status).toBe(200);
  expect(created).toBe(0);
  const post = context("POST", { connectionId: option.connectionId,
    hostOptionId: option.hostOptionId, expectedConnectionRevision: option.expectedConnectionRevision,
    acceptedCustomerComputeCost: true }, port);
  const postCtx = { ...post, operations: getCtx.operations, store: getCtx.store } as ControlDispatchContext;
  expect((await handleRunnerRegistrations(postCtx, ["runner-registrations"], "POST"))?.status).toBe(201);
  expect(created).toBe(1);
  expect(registered).toBe(1);
});
