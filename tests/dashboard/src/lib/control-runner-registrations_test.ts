import { afterEach, expect, test } from "bun:test";
import {
  readRunnerRegistrations,
  registerRunnerDestination,
  removeRunnerDestination,
} from "../../../../dashboard/src/lib/control-api-runner-registrations.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const option = {
  hostOptionId: "docker-enrolled", connectionId: "conn_one",
  connectionName: "My Docker host", destinationLabel: "Docker",
  providerSource: "registry.terraform.io/example/docker",
  standardImageDigest: `sha256:${"a".repeat(64)}`,
  expectedConnectionRevision: `sha256:${"b".repeat(64)}`,
  costOwner: "customer",
};
const registration = {
  id: "runreg_one", profileId: "oci-example", connectionId: "conn_one",
  hostOptionId: "docker-enrolled", destinationLabel: "Docker",
  imageDigest: option.standardImageDigest, revision: 1, status: "active",
};

test("Runner enrollment client sends only the approved option and current Connection revision", async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input, init) => {
    const method = init?.method ?? "GET";
    calls.push({ url: String(input), method,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const response = method === "GET" ? { options: [option], registrations: [registration] } :
      method === "POST" ? { registration } : { removed: true };
    return Response.json(response);
  }) as typeof fetch;
  expect((await readRunnerRegistrations("ws_one")).options).toHaveLength(1);
  await registerRunnerDestination({
    connectionId: option.connectionId, hostOptionId: option.hostOptionId,
    expectedConnectionRevision: option.expectedConnectionRevision as `sha256:${string}`,
    workspaceId: "ws_one", acceptedCustomerComputeCost: true,
  });
  await removeRunnerDestination(registration.id, 1);
  expect(calls).toEqual([
    { url: "/api/v1/runner-registrations?workspaceId=ws_one", method: "GET" },
    { url: "/api/v1/runner-registrations", method: "POST", body: {
      connectionId: option.connectionId, hostOptionId: option.hostOptionId,
      expectedConnectionRevision: option.expectedConnectionRevision,
      workspaceId: "ws_one", acceptedCustomerComputeCost: true,
    } },
    { url: "/api/v1/runner-registrations/runreg_one", method: "DELETE",
      body: { expectedRevision: 1 } },
  ]);
});

test("Runner catalog rejects an unpinned host option", async () => {
  globalThis.fetch = (async () => Response.json({ options: [{ ...option,
    standardImageDigest: "latest" }], registrations: [] })) as typeof fetch;
  await expect(readRunnerRegistrations()).rejects.toThrow("Invalid Runner host option");
});

test("an unlabeled or malformed destination cannot accept a compute cost acknowledgement", async () => {
  for (const broken of [
    { hostOptionId: undefined }, { connectionId: null }, { connectionName: " " },
    { destinationLabel: ["Docker"] }, { standardImageDigest: [option.standardImageDigest] },
  ]) {
    globalThis.fetch = (async () => Response.json({ options: [{ ...option, ...broken }], registrations: [] })) as typeof fetch;
    await expect(readRunnerRegistrations()).rejects.toThrow("Invalid Runner host option");
  }
});

test("a confirmation for another connection, host or workspace cannot confirm enrollment", async () => {
  for (const other of [{ connectionId: "conn_two" }, { hostOptionId: "another" }, { workspaceId: "ws_two" }]) {
    globalThis.fetch = (async () => Response.json({ registration: { ...registration, ...other } })) as typeof fetch;
    await expect(registerRunnerDestination({
      connectionId: option.connectionId, hostOptionId: option.hostOptionId,
      expectedConnectionRevision: option.expectedConnectionRevision as `sha256:${string}`,
      workspaceId: "ws_one", acceptedCustomerComputeCost: true,
    })).rejects.toThrow("did not match the selected destination");
  }
});
