import { expect, test } from "bun:test";
import { operatorControlMcpResource } from "../../../deploy/operator-control-mcp.ts";
import { workerInterfaceOAuth2ResourceAuthorizer } from "../../../worker/src/worker_service.ts";

const issuer = "https://app.takosumi.com";

test("built-in Operator MCP authority is resolved before an external authorizer", async () => {
  let externalCalls = 0;
  const authorize = workerInterfaceOAuth2ResourceAuthorizer(
    {
      TAKOSUMI_OPERATOR_CONTROL_MCP_ENABLED: "1",
      TAKOSUMI_ACCOUNTS_ISSUER: issuer,
    },
    {
      getPublicHostReservation: () => Promise.resolve(undefined),
    },
    () => {
      externalCalls += 1;
      return Promise.resolve(false);
    },
  );

  expect(
    await authorize({
      workspaceId: "workspace_a",
      interfaceId: "interface_operator",
      ownerRef: { kind: "Capsule", id: "capsule_operator" },
      resource: operatorControlMcpResource(issuer),
    }),
  ).toBe(true);
  expect(externalCalls).toBe(0);
});

test("Capsule public-host authority precedes external authority and external resources fall through", async () => {
  let externalCalls = 0;
  const authorize = workerInterfaceOAuth2ResourceAuthorizer(
    {
      TAKOSUMI_OPERATOR_CONTROL_MCP_ENABLED: "0",
      TAKOSUMI_ACCOUNTS_ISSUER: issuer,
    },
    {
      getPublicHostReservation: (hostname) =>
        Promise.resolve(
          hostname === "capsule.example"
            ? {
                hostname,
                workspaceId: "workspace_a",
                capsuleId: "capsule_a",
                status: "reserved" as const,
                ownerAccountId: "account_a",
                ownership: "workspace" as const,
                createdAt: "2026-08-22T00:00:00.000Z",
                updatedAt: "2026-08-22T00:00:00.000Z",
              }
            : undefined,
        ),
    },
    () => {
      externalCalls += 1;
      return Promise.resolve(true);
    },
  );

  expect(
    await authorize({
      workspaceId: "workspace_a",
      interfaceId: "interface_local",
      ownerRef: { kind: "Capsule", id: "capsule_a" },
      resource: "https://capsule.example/mcp",
    }),
  ).toBe(true);
  expect(externalCalls).toBe(0);

  expect(
    await authorize({
      workspaceId: "workspace_a",
      interfaceId: "interface_external",
      ownerRef: { kind: "Capsule", id: "capsule_a" },
      resource: "https://external.example/mcp",
    }),
  ).toBe(true);
  expect(externalCalls).toBe(1);
});

const question = {
  workspaceId: "workspace_a",
  interfaceId: "interface_a",
  ownerRef: { kind: "Capsule" as const, id: "capsule_a" },
  resource: "https://w-0123456789abcdef.app.example/mcp",
};
const ownership = (ownerAccountId: string | null) => ({
  getOwnership: (capsuleId: string) =>
    Promise.resolve(
      ownerAccountId === null
        ? undefined
        : {
            capsuleId,
            ownerAccountId,
            ownershipEpoch: 1,
            managementState: "active" as const,
            managementEpoch: 1,
            storageRoot: `app/${capsuleId}`,
          },
    ),
});
/** Takosumi Web bound to a Takoserver whose Control gives this reply. */
function withTakoserver(
  reply: () => Promise<unknown>,
  owner: string | null = "tsub_owner_a",
) {
  const asked: unknown[] = [];
  const authorize = workerInterfaceOAuth2ResourceAuthorizer(
    {
      TAKOSUMI_WEB_BILLING: {
        webBilling: () => Promise.reject(new Error("not a billing call")),
        holdsAppAddress: (input: unknown) => {
          asked.push(input);
          return reply();
        },
      },
    } as never,
    { getPublicHostReservation: () => Promise.resolve(undefined) },
    undefined,
    ownership(owner),
    50,
  );
  return { asked, authorize };
}

test("Takoserver is asked about the exact address for the recorded owner of the app", async () => {
  for (const answer of [true, false]) {
    const { asked, authorize } = withTakoserver(() => Promise.resolve(answer));
    expect(await authorize(question)).toBe(answer);
    expect(asked).toEqual([
      { v: 1, subject: "tsub_owner_a", address: question.resource },
    ]);
  }
  // Without an owner that Takoserver could know, nobody can have proven anything.
  for (const owner of [null, "account_a", "tsub_a/b"]) {
    const { asked, authorize } = withTakoserver(() => Promise.resolve(true), owner);
    expect(await authorize(question)).toBe(false);
    expect(asked).toEqual([]);
  }
  const workspaceOwned = withTakoserver(() => Promise.resolve(true));
  expect(
    await workspaceOwned.authorize({
      ...question,
      ownerRef: { kind: "Workspace", id: "workspace_a" },
    }),
  ).toBe(false);
  expect(workspaceOwned.asked).toEqual([]);
});

test("only a clear yes or no of Takoserver is an answer", async () => {
  const missing = () =>
    Promise.reject(
      new TypeError('The RPC receiver does not implement the method "holdsAppAddress".'),
    );
  for (const reply of [
    missing,
    () => Promise.reject(new Error("Network connection lost")),
    () => Promise.resolve(null),
    () => Promise.resolve(undefined),
    () => Promise.resolve("true"),
    () => Promise.resolve(new Response("true")),
    () => new Promise(() => {}),
  ]) {
    await expect(withTakoserver(reply).authorize(question)).rejects.toThrow(
      "Takoserver did not answer",
    );
  }
});

test("a host without Takoserver says that nobody here knows the address", async () => {
  const authorize = workerInterfaceOAuth2ResourceAuthorizer(
    {},
    { getPublicHostReservation: () => Promise.resolve(undefined) },
    undefined,
    ownership("tsub_owner_a"),
  );
  expect(await authorize(question)).toBeUndefined();
});
