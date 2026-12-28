import { expect, test } from "bun:test";
import { handleAuthenticatedControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { createInMemoryInterfaceStores } from "../../../../core/domains/interfaces/mod.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";

test("home app projection keeps authorized launcher facts without unrelated management reads", async () => {
  const ledger = new InMemoryOpenTofuControlStore();
  const { operations } = await createTakosumiService({
    role: "takosumi-api",
    authorizeInterfaceBearer: () => undefined,
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: ledger,
    interfaceStores: createInMemoryInterfaceStores(),
  });
  const store = new InMemoryAccountsStore();
  await store.saveAccount({ subject: "home-owner", createdAt: Date.now(), updatedAt: Date.now() });
  const { capsule, installConfig } = await seedCapsuleModel(ledger, {
    workspaceId: "ws_home", capsuleId: "cap_home", name: "Home app",
    sourceId: "src_home", snapshotId: "snap_home", installConfigId: "cfg_home",
  });
  await ledger.putCapsule({ ...capsule, status: "active", currentStateGeneration: 1 });
  await operations.appOwnership.initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: "home-owner", ownershipEpoch: 0,
    managementState: "active", managementEpoch: 0, storageRoot: "apps/cap_home",
  });
  const counts: Record<string, number> = {};
  const trace = (object: object, key: string) => {
    const target = object as Record<string, (...args: never[]) => unknown>;
    const original = target[key]?.bind(object);
    if (!original) return;
    target[key] = (...args: never[]) => {
      counts[key] = (counts[key] ?? 0) + 1;
      return original(...args);
    };
  };
  trace(operations.appAccess, "listAccessibleApps");
  trace(operations.appAccess, "resolveAppAccess");
  trace(operations.capsules, "getProviderBindingSetByCapsule");
  trace(operations.capsules, "uninstallAdmission");
  trace(operations.connections, "listProviderConnections");
  trace(operations, "listOperatorConnections");
  trace(operations.connections, "listOwnedConnections");
  trace(operations.interfaces, "listCapsuleInterfaceLinks");
  trace(operations.interfaces, "listProviderCapsuleInterfaceLinks");

  const url = new URL("https://app.fixture.invalid/api/v1/apps?projection=home");
  const response = await handleAuthenticatedControlRoute({
    request: new Request(url), url, store, operations, subject: "home-owner", credential: "session",
  });
  expect(response?.status).toBe(200);
  const body = await response!.json();
  expect(body).toMatchObject({
    projection: "home",
    apps: [{ capsuleId: capsule.id, role: "owner", state: "installed", screens: [] }],
  });
  expect(counts.listAccessibleApps).toBe(1);
  // One resolver call is inside the access-page implementation; the route
  // performs a second live owner/epoch recheck before reading capsule facts.
  expect(counts.resolveAppAccess).toBe(2);
  expect(counts.getProviderBindingSetByCapsule).toBe(1);
  expect(counts.listProviderConnections ?? 0).toBe(0);
  expect(counts.listOperatorConnections ?? 0).toBe(0);
  expect(counts.listOwnedConnections ?? 0).toBe(0);
  expect(counts.uninstallAdmission ?? 0).toBe(0);
  expect(counts.listCapsuleInterfaceLinks ?? 0).toBe(0);
  expect(counts.listProviderCapsuleInterfaceLinks ?? 0).toBe(0);

  trace(operations.interfaces, "listAuthorizedUiSurfaceCandidatesForPrincipalPage");
  const expectStoreState = async (state: string) => {
    const before = { ...counts };
    const target = new URL("https://app.fixture.invalid/api/v1/apps?projection=installed");
    const inventory = await handleAuthenticatedControlRoute({
      request: new Request(target), url: target, store, operations, subject: "home-owner", credential: "session",
    });
    expect(inventory?.status).toBe(200);
    expect(await inventory!.json()).toMatchObject({
      projection: "installed", complete: true, installedApps: [{ capsuleId: capsule.id, state }],
    });
    for (const key of ["uninstallAdmission", "listProviderCapsuleInterfaceLinks",
      "listAuthorizedUiSurfaceCandidatesForPrincipalPage"]) {
      expect(counts[key] ?? 0, key).toBe(before[key] ?? 0);
    }
  };
  await expectStoreState("installed");

  const invalidUrl = new URL("https://app.fixture.invalid/api/v1/apps?projection=other");
  const invalid = await handleAuthenticatedControlRoute({
    request: new Request(invalidUrl), url: invalidUrl, store, operations,
    subject: "home-owner", credential: "session",
  });
  expect(invalid?.status).toBe(400);

  const legacyUrl = new URL("https://app.fixture.invalid/api/v1/apps");
  const legacy = await handleAuthenticatedControlRoute({
    request: new Request(legacyUrl), url: legacyUrl, store, operations,
    subject: "home-owner", credential: "session",
  });
  expect(legacy?.status).toBe(200);
  expect(await legacy!.json()).not.toHaveProperty("projection");

  const capsuleOperations = operations.capsules as unknown as Record<string, (...args: never[]) => unknown>;
  capsuleOperations.getProviderBindingSetByCapsule = async () => ({
    id: "binding-home", workspaceId: capsule.workspaceId, capsuleId: capsule.id,
    environment: capsule.environment,
    bindings: [{ provider: "registry.terraform.io/hashicorp/aws", connectionId: "missing-connection" }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const boundUrl = new URL("https://app.fixture.invalid/api/v1/apps?projection=home");
  const bound = await handleAuthenticatedControlRoute({
    request: new Request(boundUrl), url: boundUrl, store, operations,
    subject: "home-owner", credential: "session",
  });
  expect(bound?.status).toBe(200);
  expect(await bound!.json()).toMatchObject({
    apps: [{ capsuleId: capsule.id, state: "needs_attention", primaryAction: "fix_connection" }],
  });

  await expectStoreState("needs_attention");
  await ledger.putInstallConfig({
    ...installConfig,
    requiredInterfaces: [{
      key: "required-service", interface: { type: "fixture.service", version: "1" },
      permissions: [], delivery: { type: "http" },
    }],
  });
  capsuleOperations.getProviderBindingSetByCapsule = async () => ({
    id: "binding-home", workspaceId: capsule.workspaceId, capsuleId: capsule.id,
    environment: capsule.environment, bindings: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const interfaceOperations = operations.interfaces as unknown as Record<string, (...args: never[]) => unknown>;
  interfaceOperations.listCapsuleInterfaceLinks = async () => [{
    id: "missing-provider-link", generation: 1,
    consumerCapsuleId: capsule.id, requirementKey: "required-service",
    interface: { type: "fixture.service", version: "1" },
    requestedPermissions: [], approvedPermissions: [], deliveryType: "http",
    providerInterfaceId: "missing-interface", providerCapsuleId: "missing-provider",
    state: "active", selection: "explicit", requestedBy: "home-owner",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }];
  const dependencyUrl = new URL("https://app.fixture.invalid/api/v1/apps?projection=home");
  const dependency = await handleAuthenticatedControlRoute({
    request: new Request(dependencyUrl), url: dependencyUrl, store, operations,
    subject: "home-owner", credential: "session",
  });
  expect(dependency?.status).toBe(200);
  expect(await dependency!.json()).toMatchObject({
    apps: [{ capsuleId: capsule.id, state: "needs_attention", primaryAction: "fix_interface_link" }],
  });
  await expectStoreState("needs_attention");
});
