import { expect, test } from "bun:test";
import { createWorkerServiceApp } from "../../../worker/src/worker_service.ts";
import ownerEntry from "../../../deploy/cloudflare/customer-runner-authority-entry.ts";
import { createCustomerRunnerHost, type CustomerRunnerHostContext,
  type CustomerRunnerHostEnv } from "../../../deploy/cloudflare/customer-runner-host.ts";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { OpenTofuController } from "../../../core/domains/deploy-control/mod.ts";
import { createDefaultRunnerProfiles } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { createRunnerTaskApprovalStore } from "../../../deploy/node-postgres/src/runner-task-approvals.ts";
import { runnerTaskHandler } from "../../../deploy/node-postgres/src/runner-task-host.ts";
import {
  composeTakoserverHostedWorkerEnv,
  OpenTofuRunOwnerObject,
} from "../../../deploy/platform/takoserver_hosted_worker.ts";
import {
  TAKOFORM_CONTAINER_FORM_URL,
  TAKOFORM_CONTAINER_LAUNCH_CAPABILITY,
  TAKOFORM_CONTAINER_V2_CAPABILITY,
} from "../../../providers/takoform/container-launch.ts";
import type { CloudflareWorkerEnv, R2Bucket } from "../../../worker/src/bindings.ts";
import {
  customerRunnerRegistrationsFor,
  cloudflareCustomerRunnerAuthorityFor,
  cloudflareCustomerRunnerAuthoritiesFor,
  type CustomerCloudflareRunnerEnvPin,
  type CustomerRemoteRunnerEnvPin,
  type CustomerRunnerEnvPin,
  type CustomerTakoformRunnerEnvPin,
} from "../../../worker/src/customer_runner_env.ts";
import {
  proposeD1CustomerRunner,
  resolveD1RunnerExecutors,
} from "../../../worker/src/d1_connection_runner.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../worker/src/d1_opentofu_store.ts";
import {
  acquireControlD1MaintenanceFence,
  releaseControlD1MaintenanceFence,
} from "../../../worker/src/d1_schema_maintenance.ts";
import { deployControlServiceOptions } from "../../../worker/src/deploy_control_seam.ts";
import { StateArtifactCrypto } from "../../../worker/src/state_crypto.ts";
import {
  fakeProviderVault,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority,
  seedCapsuleModel,
} from "../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { validateCloudflareContainerConnection, validateCloudflarePrivateContainerHostConnection } from "../../../providers/cloudflare/container-launch.ts";

const OWNER = "tsub_owner_1";
const WORKSPACE = "ws_customer_1";
const CONNECTION_ID = "conn_customer_1";
const EXECUTOR_ID = "docker.customer_1";
const IMAGE_DIGEST = authority.executorArtifact.digest;
const REMOTE_ORIGIN = "https://runner-host.internal.example";
const TAKOFORM_HOST_ORIGIN = "https://host.customer-takoform.net";
const TAKOFORM_RELAY_ORIGIN = "https://relay.customer-takoform.net";
const TAKOFORM_EXECUTOR_ID = "takoform.customer_edge_v2";
const TAKOFORM_IMAGE_REF = `ghcr.io/takos-inc/takosumi-runner-readonly-mirror@${IMAGE_DIGEST}`;
const TAKOFORM_HOST_TOKEN = "tf_customer_host_bearer_token_0123456789abcdef";
const TAKOFORM_RELAY_TOKEN = "tf_customer_relay_bearer_token_fedcba9876543210";
const TAKOFORM_REGISTRY_AUTH = JSON.stringify({ bearer: "ghcr_registry_pull_token_0123456789" });
const TIME = "2026-12-22T00:00:00.000Z";

async function seedD1(
  role: "owner" | "admin" | "member" | "viewer" = "owner",
  status: "active" | "suspended" = "active",
) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const fence = await acquireControlD1MaintenanceFence(
    db,
    {
      sourceCommit: "a".repeat(40),
      manifestDigest: "sha256:" + "b".repeat(64),
      environment: "test",
      databaseRole: "in_place",
      releasePolicy: "in_place",
    },
    "2026-12-22T00:00:00.000Z",
  );
  await releaseControlD1MaintenanceFence(db, fence, "2026-12-22T00:00:01.000Z");
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const initialOwnerId = role === "owner" && status === "active" ? OWNER : "tsub_ws_root_owner";
  const created = await store.createWorkspaceWithInitialOwner(
    {
      id: WORKSPACE,
      handle: "customer-ws",
      displayName: "Customer Workspace",
      type: role === "owner" && status === "active" ? "personal" : "team",
      ownerUserId: initialOwnerId,
      createdAt: TIME,
      updatedAt: TIME,
    },
    {
      id: "wsm_root_owner",
      workspaceId: WORKSPACE,
      accountId: initialOwnerId,
      roles: ["owner"],
      status: "active",
      createdAt: TIME,
      updatedAt: TIME,
    },
  );
  expect(created).not.toBeNull();
  if (initialOwnerId !== OWNER) {
    await store.putWorkspaceMember({
      id: "wsm_target_actor",
      workspaceId: WORKSPACE,
      accountId: OWNER,
      roles: [role],
      status,
      createdAt: TIME,
      updatedAt: TIME,
    });
  }
  const connection = {
    id: CONNECTION_ID,
    ownerAccountId: OWNER,
    scope: "personal" as const,
    provider: "cloudflare/cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    displayName: "My Docker Host",
    status: "verified" as const,
    materialization: "secret" as const,
    envNames: ["CLOUDFLARE_API_TOKEN"],
    createdAt: TIME,
    updatedAt: TIME,
    verifiedAt: TIME,
    credentialVerification: {
      kind: "takosumi.credential-verification@v1" as const,
      verifierId: "cloudflare",
      capabilities: ["cloudflare.account-workers-subdomain.v1"],
    },
  };
  await store.putConnection(connection);
  return { db, store, connection };
}

function basePin(
  profileId: string,
  overrides: Partial<CustomerRemoteRunnerEnvPin> = {},
): CustomerRemoteRunnerEnvPin {
  return {
    profileId,
    connectionId: CONNECTION_ID,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
    remoteOrigin: REMOTE_ORIGIN,
    serviceBindingName: "CUSTOMER_RUNNER_VPC",
    label: "Docker",
    ...overrides,
  };
}

function baseTakoformPin(
  profileId: string,
  overrides: Partial<CustomerTakoformRunnerEnvPin> = {},
): CustomerTakoformRunnerEnvPin {
  return {
    kind: "takoform",
    profileId,
    connectionId: CONNECTION_ID,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: TAKOFORM_EXECUTOR_ID,
    imageRef: TAKOFORM_IMAGE_REF,
    imageDigest: IMAGE_DIGEST,
    hostOrigin: TAKOFORM_HOST_ORIGIN,
    relayOrigin: TAKOFORM_RELAY_ORIGIN,
    tokenSecretName: "CUSTOMER_RUNNER_TOKEN_TAKOFORM",
    label: "Takoform",
    ...overrides,
  };
}

test("explicit Cloudflare customer Runner pin uses only the private host binding and fixed origin", async () => {
  const { db } = await seedD1();
  const pin: CustomerCloudflareRunnerEnvPin = {
    kind: "cloudflare", profileId: "oci-" + "c".repeat(64),
    connectionId: CONNECTION_ID, ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: "cloudflare.customer_1", imageDigest: IMAGE_DIGEST,
    accountId: "a".repeat(32), imageName: "CustomerRunner", instance: "lite",
    serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST", label: "Customer Cloudflare",
    registrationScope: "account",
  };
  const fetcher = { async fetch() { return new Response(null, { status: 503 }); } };
  const env = { ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([pin]), CUSTOMER_RUNNER_CLOUD_HOST: fetcher } as unknown as CloudflareWorkerEnv;
  const [registration] = customerRunnerRegistrationsFor(env);
  expect(registration?.remote?.origin).toBe("https://customer-runner.internal");
  expect(registration?.cloudflare).toEqual({ accountId: pin.accountId,
    imageName: pin.imageName, instance: pin.instance });
  expect(registration?.authorize).toBe("cloudflare-owner");
  expect(registration?.registrationScope).toBe("account");
  expect(await registration?.imagePolicy.verify({ connectionId: CONNECTION_ID,
    ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: pin.executorId, imageDigest: IMAGE_DIGEST })).toMatchObject({ trusted: false });
  const authorityHost = cloudflareCustomerRunnerAuthorityFor({ TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(pin) });
  expect(authorityHost.options.profileId).toBe(pin.profileId);
  expect(authorityHost.host.registrationScope).toBe("account");
  for (const invalidPin of [
    { ...pin, remoteOrigin: "https://attacker.example" },
    { ...pin, imageRef: "runner:latest" },
    { ...pin, accountId: "b" },
    { ...pin, instance: "unknown" },
    { ...pin, serviceBindingName: "HOSTED" },
    { ...pin, serviceBindingName: "CUSTOMER_RUNNER_OWNER" },
    { ...pin, launchAuthority: "credential-upgrade" },
    { ...pin, registrationScope: "workspace" },
  ]) {
    expect(() => customerRunnerRegistrationsFor({ ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([invalidPin]), CUSTOMER_RUNNER_CLOUD_HOST: fetcher,
    } as unknown as CloudflareWorkerEnv)).toThrow();
  }
  expect(() => customerRunnerRegistrationsFor({ ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([pin]),
  } as unknown as CloudflareWorkerEnv)).toThrow("missing from Worker env");
  expect(() => cloudflareCustomerRunnerAuthorityFor({ TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify([pin]),
  })).toThrow("one closed cloudflare entry");
});

test("a second personal Cloudflare pin retains the Workspace profile on one private host", async () => {
  const { db } = await seedD1();
  const workspace: CustomerCloudflareRunnerEnvPin = {
    kind: "cloudflare", profileId: "oci-" + "1".repeat(64),
    connectionId: CONNECTION_ID, ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: "customer.cloudflare.workspace", imageDigest: IMAGE_DIGEST,
    accountId: "a".repeat(32), imageName: "CustomerRunner", instance: "lite",
    serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST", launchAuthority: "private-container-host-v1",
    label: "Workspace Cloudflare",
  };
  const account: CustomerCloudflareRunnerEnvPin = {
    ...workspace, profileId: "oci-" + "2".repeat(64),
    executorId: "customer.cloudflare.account", registrationScope: "account",
    label: "Personal Cloudflare",
  };
  const fetcher = { async fetch() { return new Response(null, { status: 503 }); } };
  const publicEnv = { ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([workspace, account]),
    CUSTOMER_RUNNER_CLOUD_HOST: fetcher } as unknown as CloudflareWorkerEnv;
  const publicPins = customerRunnerRegistrationsFor(publicEnv);
  expect(publicPins.map((item) => [item.approved.profileId, item.registrationScope])).toEqual([
    [workspace.profileId, undefined], [account.profileId, "account"],
  ]);
  expect(publicPins[0]?.remote?.client).not.toBeUndefined();
  expect(publicPins[1]?.remote?.client).not.toBeUndefined();
  const authorityEnv = { TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify([workspace, account]) };
  const privatePins = cloudflareCustomerRunnerAuthoritiesFor(authorityEnv);
  expect(privatePins.map((item) => [item.options.profileId, item.host.registrationScope])).toEqual([
    [workspace.profileId, undefined], [account.profileId, "account"],
  ]);
  expect(cloudflareCustomerRunnerAuthorityFor({ ...authorityEnv,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(workspace) }).options.profileId)
    .toBe(workspace.profileId);
  for (const invalid of [
    [account, workspace],
    [workspace, { ...account, executorId: workspace.executorId }],
    [workspace, { ...account, profileId: workspace.profileId }],
    [workspace, { ...account, connectionId: "conn_other" }],
    [workspace, { ...account, imageDigest: `sha256:${"3".repeat(64)}` }],
    [workspace, { ...account, serviceBindingName: "CUSTOMER_RUNNER_OTHER" }],
    [workspace, { ...account, launchAuthority: undefined }],
    [workspace, { ...account, ownerAccountId: "other" }],
    [workspace, { ...account, registrationScope: undefined }],
    [workspace],
  ]) {
    expect(() => cloudflareCustomerRunnerAuthoritiesFor({ ...authorityEnv,
      TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(invalid) })).toThrow();
    if (invalid.length > 1 && invalid.some((item) => item.registrationScope === "account")) {
      expect(() => customerRunnerRegistrationsFor({ ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
        TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify(invalid), CUSTOMER_RUNNER_CLOUD_HOST: fetcher,
        CUSTOMER_RUNNER_OTHER: fetcher } as unknown as CloudflareWorkerEnv)).toThrow();
    }
  }
});

test("one private owner service resolves either pinned profile without choosing a new authority", async () => {
  const { db, store, connection } = await seedD1();
  const accountId = "a".repeat(32);
  await store.putConnection({ ...connection, scopeHints: {
    providerSettings: { accountId, workersSubdomain: "customer" },
    moduleInputDefaults: { cloudflare_account_id: accountId,
      cloudflare_workers_subdomain: "customer" },
  } });
  const makePin = async (executorId: string, registrationScope?: "account") => {
    const target = { connectionId: CONNECTION_ID, ownerAccountId: OWNER,
      workspaceId: WORKSPACE, executorId, imageDigest: IMAGE_DIGEST };
    const imagePolicy = { standardExecutorId: executorId, standardImageDigest: IMAGE_DIGEST,
      label: "Customer Cloudflare", verify: async () => ({ imageDigest: IMAGE_DIGEST,
        trusted: true, compatible: true }) };
    const proposed = await proposeD1CustomerRunner(db, target, {
      imagePolicy, canRunInWorkspace: async (account, workspace) =>
        account === OWNER && workspace === WORKSPACE,
    });
    await store.putRunnerProfile({ ...createDefaultRunnerProfiles(1)[0]!, id: proposed.profileId,
      executorId, executionEvidenceAuthority: authority });
    return { kind: "cloudflare" as const, ...target, profileId: proposed.profileId,
      accountId, imageName: "CustomerRunner", instance: "lite" as const,
      serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST",
      launchAuthority: "private-container-host-v1" as const,
      ...(registrationScope ? { registrationScope } : {}) };
  };
  const workspace = await makePin("customer.cloudflare.workspace");
  const account = await makePin("customer.cloudflare.account", "account");
  const env = { TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify([workspace, account]) };
  let openedPrimarySessions = 0;
  const sessionDb = Object.assign(Object.create(db) as typeof db, {
    withSession(constraint: string) {
      expect(constraint).toBe("first-primary");
      openedPrimarySessions += 1;
      return db;
    },
  });
  const requestAuthority = () => cloudflareCustomerRunnerAuthoritiesFor({
    ...env, TAKOSUMI_CONTROL_DB: sessionDb,
  });
  const firstRequest = requestAuthority();
  expect(openedPrimarySessions).toBe(0);
  expect(firstRequest[1]!.options.db).toBe(db);
  expect(firstRequest[1]!.options.db).toBe(db);
  expect(openedPrimarySessions).toBe(1);
  const nextRequest = requestAuthority();
  expect(openedPrimarySessions).toBe(1);
  expect(nextRequest[0]!.options.db).toBe(db);
  expect(openedPrimarySessions).toBe(2);
  const profile = (id: string) => ownerEntry.fetch(new Request(
    "https://customer-runner-owner.internal/v1/runner-owner/profile", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: id, nonce: "11111111-1111-4111-8111-111111111111" }),
    }), env);
  for (const id of [workspace.profileId, account.profileId]) {
    const response = await profile(id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileId: id, imageDigest: IMAGE_DIGEST,
      imageName: "CustomerRunner", enrollmentCurrent: true });
  }
  expect((await profile("oci-" + "f".repeat(64))).status).toBe(403);
  const wrong = await ownerEntry.fetch(new Request(
    "https://customer-runner-owner.internal/v1/runner-owner/task", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ invocationDigest: `sha256:${"f".repeat(64)}`,
        nonce: "11111111-1111-4111-8111-111111111111" }),
    }), env);
  expect(wrong.status).toBe(403);
});

test("deployment-only Cloudflare connection needs explicit private host mode on both pins", async () => {
  const { db, store, connection } = await seedD1();
  const accountId = "a".repeat(32);
  const verified = { ...connection, scopeHints: {
    providerSettings: { accountId, workersSubdomain: "customer" },
    moduleInputDefaults: { cloudflare_account_id: accountId,
      cloudflare_workers_subdomain: "customer" },
  } };
  await store.putConnection(verified);
  expect(validateCloudflareContainerConnection(verified, accountId)).toMatchObject({
    ok: false, reason: "deployment_only_connection",
  });
  expect(validateCloudflarePrivateContainerHostConnection(verified, accountId)).toMatchObject({ ok: true });
  const pin: CustomerCloudflareRunnerEnvPin = {
    kind: "cloudflare", profileId: "oci-" + "c".repeat(64),
    connectionId: CONNECTION_ID, ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: "cloudflare.customer_1", imageDigest: IMAGE_DIGEST,
    accountId, imageName: "CustomerRunner", instance: "lite",
    serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST", label: "Customer Cloudflare",
    launchAuthority: "private-container-host-v1",
  };
  const fetcher = { async fetch() { return new Response(null, { status: 503 }); } };
  const env = { ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([pin]), CUSTOMER_RUNNER_CLOUD_HOST: fetcher } as unknown as CloudflareWorkerEnv;
  const [registered] = customerRunnerRegistrationsFor(env);
  expect(registered?.remote?.launchAuthority).toBe("private-container-host-v1");
  expect(registered?.remote?.accountId).toBe(accountId);
  expect(registered?.remote?.imageName).toBe(pin.imageName);
  expect(registered?.cloudflare?.launchAuthority).toBe("private-container-host-v1");
  expect(composeTakoserverHostedWorkerEnv(env).TAKOSUMI_RUNNER_HOST_COMPOSITION
    ?.connectionRunners?.[0]?.host.launchVerifier?.verifyBeforeRegistration).toBe(true);
  expect(await registered?.imagePolicy.verify({ connectionId: CONNECTION_ID,
    ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: pin.executorId, imageDigest: IMAGE_DIGEST })).toMatchObject({ trusted: true });
  const authorityPin = cloudflareCustomerRunnerAuthorityFor({ TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(pin) });
  expect(authorityPin.options.launchAuthority).toBe("private-container-host-v1");
  expect(await authorityPin.options.imagePolicy.verify({ connectionId: CONNECTION_ID,
    ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: pin.executorId, imageDigest: IMAGE_DIGEST })).toMatchObject({ trusted: true });
  const legacy = customerRunnerRegistrationsFor({ ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...pin, launchAuthority: undefined }]),
    CUSTOMER_RUNNER_CLOUD_HOST: fetcher } as unknown as CloudflareWorkerEnv)[0];
  expect(await legacy?.imagePolicy.verify({ connectionId: CONNECTION_ID,
    ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: pin.executorId, imageDigest: IMAGE_DIGEST })).toMatchObject({ trusted: false });
  expect(() => cloudflareCustomerRunnerAuthorityFor({ TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify({ ...pin,
      launchAuthority: "credential-upgrade" }) })).toThrow();
});

test("private Cloudflare offer boots with external compute, stays opt-in and survives revocation", async () => {
  const { db, store, connection } = await seedD1();
  const accountId = "a".repeat(32);
  const verified = { ...connection, displayName: "", scopeHints: {
    providerSettings: { accountId, workersSubdomain: "customer" },
    moduleInputDefaults: { cloudflare_account_id: accountId, cloudflare_workers_subdomain: "customer" },
  } };
  await store.putConnection(verified);
  const target = { ownerAccountId: OWNER, workspaceId: WORKSPACE, connectionId: CONNECTION_ID,
    executorId: "customer.cloudflare", imageDigest: "sha256:" + "8".repeat(64) };
  const revision = await stableJsonDigest(verified);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7);
  const pin: CustomerCloudflareRunnerEnvPin = {
    kind: "cloudflare", ...target, profileId, accountId, imageName: "runner", instance: "standard-1",
    serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST", label: "Cloudflare Containers",
    registrationScope: "account",
    launchAuthority: "private-container-host-v1",
  };
  const ownerEnv = { TAKOSUMI_CONTROL_DB: db, TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(pin) };
  const calls: string[] = [];
  class Base { constructor(_ctx: CustomerRunnerHostContext, _env: CustomerRunnerHostEnv) {} }
  const Host = createCustomerRunnerHost(Base);
  const host = new Host({
    container: { images: { runner: "registry.cloudflare.com/" + accountId + "/staged@" + target.imageDigest },
      running: false,
      start() { throw new Error("discovery must not start a guest"); },
      getTcpPort() { throw new Error("no guest"); },
      async destroy() { throw new Error("no guest"); } },
    storage: {} as CustomerRunnerHostContext["storage"],
  }, {
    CUSTOMER_RUNNER_OWNER: { fetch: request => ownerEntry.fetch(request, ownerEnv) },
    CUSTOMER_RUNNER_ACCOUNT_ID: accountId, CUSTOMER_RUNNER_LAUNCH_AUTHORITY: "private-container-host-v1",
    CUSTOMER_RUNNER_INSTANCE: "standard-1", CUSTOMER_RUNNER_IMAGE_NAME: "runner",
    CUSTOMER_RUNNER_IMAGE_DIGEST: target.imageDigest, CUSTOMER_RUNNER_ENABLE_INTERNET: "true",
  });
  const raw = {
    TAKOSUMI_CONTROL_DB: db, TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_DEPLOY_CONTROL_TOKEN: "control-test-only", TAKOSUMI_ENVIRONMENT: "test", TAKOSUMI_DEV_MODE: "1",
    TAKOSUMI_SECRET_STORE_PASSPHRASE: "synthetic-integration-passphrase-".repeat(2),
    TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_TAKOFORM_RUNNER_IMAGE: "ghcr.io/takos-inc/takosumi-runner@" + authority.executorArtifact.digest,
    TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: JSON.stringify([
      { id: "host-staging", label: "Takoserver", endpoint: "https://example-host.test", autoConnect: true },
    ]),
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + profileId,
    TAKOSUMI_DEFAULT_RUNNER_PROFILE_ID: "opentofu-default",
    TAKOSUMI_EXECUTION_HOST: { async fetch() { throw new Error("no paid dispatch during setup"); } },
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([pin]),
    CUSTOMER_RUNNER_CLOUD_HOST: { async fetch(request: Request) {
      calls.push(new URL(request.url).pathname.split("/").at(-1)!);
      return host.fetch(request);
    } },
  };
  expect(() => composeTakoserverHostedWorkerEnv(raw as unknown as CloudflareWorkerEnv))
    .toThrow("requires release pins");
  const env = composeTakoserverHostedWorkerEnv({ ...raw, ...releasePinEnv() } as unknown as CloudflareWorkerEnv);
  const options = deployControlServiceOptions(env);
  const { operations } = await createWorkerServiceApp(env, "takosumi-api", {
    ...options, operatorInstallConfigs: [],
  });
  const profiles = async (subject: string) =>
    (await operations.listRunnerProfiles(subject, undefined)).runnerProfiles.map(p => p.id);
  const registrations = operations.runnerRegistrations!;
  expect(await profiles(OWNER)).toEqual(["opentofu-default"]);
  expect((await registrations.list("another")).options).toEqual([]);
  expect(calls).toEqual([]);
  const available = await registrations.list(OWNER);
  expect(available.options).toHaveLength(1);
  expect(calls).toEqual(["verify"]);
  expect(available.registrations).toHaveLength(0);
  const option = available.options[0]!;
  const added = await registrations.register({ subject: OWNER,
    connectionId: CONNECTION_ID, hostOptionId: option.hostOptionId,
    expectedConnectionRevision: option.expectedConnectionRevision, acceptedCustomerComputeCost: true });
  expect((await profiles(OWNER)).sort()).toEqual([profileId, "opentofu-default"].sort());
  expect((await operations.listRunnerProfiles(OWNER, undefined)).runnerConnectionNames?.[profileId])
    .toBe("Cloudflare Containers");
  expect(await profiles("another")).toEqual(["opentofu-default"]);
  expect(await registrations.remove({ subject: OWNER, id: added.registration.id,
    expectedRevision: added.registration.revision })).toBe(true);
  expect(await profiles(OWNER)).toEqual(["opentofu-default"]);
  expect(calls.every(c => c === "verify")).toBe(true);
  expect((await db.prepare("select * from connection_runner_launches").all()).results).toEqual([]);
  expect((await db.prepare("select * from customer_runner_task_approvals").all()).results).toEqual([]);
});

// Keep union export type-checked for callers importing CustomerRunnerEnvPin.
const _pinTypeCheck: CustomerRunnerEnvPin | undefined = undefined;
void _pinTypeCheck;

function releasePinEnv() {
  return {
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: authority.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: authority.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: "sha256:" + "f".repeat(64),
  };
}

test("unset or empty TAKOSUMI_CUSTOMER_RUNNERS is a complete no-op", () => {
  const unsetEnv = { ...releasePinEnv() } as unknown as CloudflareWorkerEnv;
  expect(customerRunnerRegistrationsFor(unsetEnv)).toEqual([]);
  const composedUnset = composeTakoserverHostedWorkerEnv(unsetEnv);
  expect(composedUnset.TAKOSUMI_RUNNER_HOST_COMPOSITION?.connectionRunners).toBeUndefined();
  expect(composedUnset.TAKOSUMI_RUNNER_HOST_COMPOSITION?.profiles).toEqual([]);

  const emptyJsonEnv = {
    ...releasePinEnv(),
    TAKOSUMI_CUSTOMER_RUNNERS: "[]",
  } as unknown as CloudflareWorkerEnv;
  expect(customerRunnerRegistrationsFor(emptyJsonEnv)).toEqual([]);
  const composedEmpty = composeTakoserverHostedWorkerEnv(emptyJsonEnv);
  expect(composedEmpty.TAKOSUMI_CUSTOMER_RUNNERS).toBeUndefined();
  expect(composedEmpty.TAKOSUMI_RUNNER_HOST_COMPOSITION?.connectionRunners).toBeUndefined();
});

test("fail-closed validation rejects malformed configs, missing bindings, reserved bindings, and mutation", () => {
  const validProfileId = "oci-" + "c".repeat(64);
  const fetcher = { async fetch() { return new Response("ok"); } };
  const valid = basePin(validProfileId);

  const invalidPayloads: ReadonlyArray<[string, Record<string, unknown>]> = [
    ["empty string", { TAKOSUMI_CUSTOMER_RUNNERS: "" }],
    ["malformed JSON", { TAKOSUMI_CUSTOMER_RUNNERS: "{bad" }],
    ["non-array JSON", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify(valid) }],
    ["non-string non-array", { TAKOSUMI_CUSTOMER_RUNNERS: 42 }],
    ["unknown key", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, authorize: "auto" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["computeProvider field rejected", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, computeProvider: "operator" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["missing imageDigest", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, imageDigest: "" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["mutable image tag", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, imageDigest: "takosumi-runner:latest" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["bad profileId", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, profileId: "custom-runner" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["default executorId", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, executorId: "opentofu.default" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["http remoteOrigin", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, remoteOrigin: "http://runner.internal" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["path in remoteOrigin", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, remoteOrigin: REMOTE_ORIGIN + "/v1" }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["missing service binding", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]) }],
    ["non-fetch binding", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]), CUSTOMER_RUNNER_VPC: { url: "https://x" } }],
    ["reserved binding HOSTED", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "HOSTED" }]), HOSTED: fetcher }],
    ["reserved binding ASSETS", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "ASSETS" }]), ASSETS: fetcher }],
    ["internal binding TAKOSUMI_BILLING rejected by prefix allowlist", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "TAKOSUMI_BILLING" }]),
      TAKOSUMI_BILLING: fetcher,
    }],
    ["internal binding TAKOSUMI_CAPSULE_OWNER_SUBJECT rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "TAKOSUMI_CAPSULE_OWNER_SUBJECT" }]),
      TAKOSUMI_CAPSULE_OWNER_SUBJECT: fetcher,
    }],
    ["internal binding TAKOSUMI_STORED_OBJECT_OWNERS rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "TAKOSUMI_STORED_OBJECT_OWNERS" }]),
      TAKOSUMI_STORED_OBJECT_OWNERS: fetcher,
    }],
    ["internal binding RUNNER rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "RUNNER" }]),
      RUNNER: fetcher,
    }],
    ["internal binding RUN_OWNER rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "RUN_OWNER" }]),
      RUN_OWNER: fetcher,
    }],
    ["non-prefixed custom binding rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "MY_CUSTOM_RUNNER" }]),
      MY_CUSTOM_RUNNER: fetcher,
    }],
    ["empty suffix CUSTOMER_RUNNER_ rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "CUSTOMER_RUNNER_" }]),
      CUSTOMER_RUNNER_: fetcher,
    }],
    ["duplicate profileId", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid, { ...valid, executorId: "docker.other" }]),
      CUSTOMER_RUNNER_VPC: fetcher,
    }],
    ["duplicate executorId", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid, { ...valid, profileId: "oci-" + "d".repeat(64) }]),
      CUSTOMER_RUNNER_VPC: fetcher,
    }],
    ["standard parity mismatch", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, standardExecutorId: "docker.std" }]),
      CUSTOMER_RUNNER_VPC: fetcher,
    }],
    ["conflict with TAKOSUMI_RUNNER_HOST_COMPOSITION", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      TAKOSUMI_RUNNER_HOST_COMPOSITION: { profiles: [] },
      CUSTOMER_RUNNER_VPC: fetcher,
    }],
  ];

  for (const [label, raw] of invalidPayloads) {
    expect(
      () => composeTakoserverHostedWorkerEnv({ ...releasePinEnv(), ...raw } as unknown as CloudflareWorkerEnv),
      label,
    ).toThrow();
  }

  // Prototype-inherited binding must NOT satisfy serviceBindingName.
  const proto = { CUSTOMER_RUNNER_VPC: fetcher };
  const inherited = Object.assign(Object.create(proto), {
    ...releasePinEnv(),
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
  });
  expect(() => customerRunnerRegistrationsFor(inherited)).toThrow("missing from Worker env");

  // Missing release pins fails closed in ownerRunnerComposition.
  expect(() =>
    composeTakoserverHostedWorkerEnv({
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as unknown as CloudflareWorkerEnv),
  ).toThrow("release pins");

  // Post-composition mutation of TAKOSUMI_CUSTOMER_RUNNERS, bindings, control DB, or host composition fails closed.
  {
    const mutable = {
      ...releasePinEnv(),
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as Record<string, unknown>;
    expect(customerRunnerRegistrationsFor(mutable as unknown as CloudflareWorkerEnv)).toHaveLength(1);
    mutable.CUSTOMER_RUNNER_VPC = { async fetch() { return new Response("swapped"); } };
    expect(() => customerRunnerRegistrationsFor(mutable as unknown as CloudflareWorkerEnv)).toThrow("cannot change");
  }
  {
    const mutableDb = {
      ...releasePinEnv(),
      TAKOSUMI_CONTROL_DB: { id: "db1" },
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as Record<string, unknown>;
    expect(customerRunnerRegistrationsFor(mutableDb as unknown as CloudflareWorkerEnv)).toHaveLength(1);
    mutableDb.TAKOSUMI_CONTROL_DB = { id: "db2" };
    expect(() => customerRunnerRegistrationsFor(mutableDb as unknown as CloudflareWorkerEnv)).toThrow("cannot change");
  }
  {
    const mutableComp = {
      ...releasePinEnv(),
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as Record<string, unknown>;
    expect(customerRunnerRegistrationsFor(mutableComp as unknown as CloudflareWorkerEnv)).toHaveLength(1);
    mutableComp.TAKOSUMI_RUNNER_HOST_COMPOSITION = { profiles: [] };
    expect(() => customerRunnerRegistrationsFor(mutableComp as unknown as CloudflareWorkerEnv)).toThrow("cannot change");
  }
});

test("supports both mTLS Fetcher and Workers VPC Service { fetch } bindings preserving receiver", async () => {
  const { db, connection } = await seedD1("owner", "active");
  const target = {
    connectionId: CONNECTION_ID,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
  };
  const proposal = await proposeD1CustomerRunner(db, target, {
    canRunInWorkspace: async () => true,
    imagePolicy: {
      standardExecutorId: EXECUTOR_ID,
      standardImageDigest: IMAGE_DIGEST,
      label: "Docker",
      verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: true, compatible: true }),
    },
  });

  // Simulate a Cloudflare Workers VPC / mTLS binding proxy that requires `this` receiver
  // and throws if `.bind` property is accessed.
  const observedReceivers: string[] = [];
  const hostDb = new DatabaseSync(":memory:");
  try {
    const approvalStore = createRunnerTaskApprovalStore(hostDb);
    approvalStore.enroll(proposal.profileId, IMAGE_DIGEST);
    const handler = runnerTaskHandler({
      database: hostDb,
      profileId: proposal.profileId,
      imageDigest: IMAGE_DIGEST,
      capacity: 1,
      enrolled: async () => approvalStore.isEnrolled(proposal.profileId, IMAGE_DIGEST),
      lookupApproval: (d) =>
        approvalStore.lookupApproval(d, { profileId: proposal.profileId, imageDigest: IMAGE_DIGEST }),
    });

    const rawBinding = {
      tag: "vpc-service-binding",
      fetch(this: { tag: string }, request: Request) {
        if (this?.tag !== "vpc-service-binding") throw new Error("lost receiver");
        observedReceivers.push(this.tag);
        return handler(request);
      },
    };
    const proxyBinding = new Proxy(rawBinding, {
      get(obj, prop) {
        if (prop === "bind") throw new Error("RPC proxy .bind must not be accessed");
        return Reflect.get(obj, prop);
      },
    });

    const rawEnv = {
      ...releasePinEnv(),
      TAKOSUMI_CONTROL_DB: db,
      TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
      TAKOSUMI_ENABLED_RUNNER_PROFILES: `opentofu-default,${proposal.profileId}`,
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([basePin(proposal.profileId)]),
      CUSTOMER_RUNNER_VPC: proxyBinding,
    } as unknown as CloudflareWorkerEnv;

    const apiEnv = composeTakoserverHostedWorkerEnv(rawEnv);
    const options = deployControlServiceOptions(apiEnv);
    const executors = await resolveD1RunnerExecutors(db, options);
    const runner = executors.get(EXECUTOR_ID);
    expect(runner).toBeDefined();
    expect(await runner!.connectionTarget!(options.runnerProfiles[1]!, WORKSPACE)).toBe(connection.displayName);
    expect(observedReceivers).toEqual(["vpc-service-binding"]);

    // API path must refuse authorize (no RunOwner storage).
    const host = apiEnv.TAKOSUMI_RUNNER_HOST_COMPOSITION!.connectionRunners![0]!.host;
    const invocation = {
      ...target,
      capsuleId: "cap_1",
      planRunId: "plan_1",
      runId: "plan_1",
      requestedBy: OWNER,
      phase: "plan" as const,
      profileId: proposal.profileId,
      connectionRevision: await stableJsonDigest(connection),
    };
    const control = { runLease: { runId: invocation.runId, leaseToken: "lease_1" } };
    await expect(host.authorize(invocation, control)).rejects.toThrow("requires a RunOwner");

    // OpenTofuRunOwnerObject binds receipt storage and enforces live task-owner approval via mTLS/VPC binding.
    const values = new Map<string, unknown>();
    values.set("run", {
      kind: "takosumi.opentofu-run-owner@v1",
      workspaceId: WORKSPACE,
      runId: invocation.runId,
      status: "running",
    });
    const memory = {
      async get<T>(key: string) { return values.get(key) as T | undefined; },
      async put<T>(key: string, value: T) { values.set(key, value); },
      async delete(key: string) { return values.delete(key); },
    };
    const storage = {
      ...memory,
      async transaction<T>(fn: (tx: typeof memory) => Promise<T>) { return fn(memory); },
      async sync() {},
    };
    const owner = new OpenTofuRunOwnerObject({ storage } as never, rawEnv as never);
    const ownerHost = owner.env.TAKOSUMI_RUNNER_HOST_COMPOSITION!.connectionRunners![0]!.host;

    // Unapproved invocation is rejected by the task host (403 -> refused).
    await expect(ownerHost.authorize(invocation, control)).rejects.toThrow("not admitted");

    // Persist exact approval on task host -> authorize succeeds with exact approval.
    const expiresAt = Date.now() + 60_000;
    const summary = await approvalStore.approve({
      invocation,
      approval: {
        executionApproved: true,
        spendingApproved: true,
        approvalId: "owner-appr-1",
        expiresAt,
      },
    });
    expect(await ownerHost.authorize(invocation, control)).toEqual({
      executionApproved: true,
      spendingApproved: true,
      approvalId: "owner-appr-1",
      expiresAt,
    });

    // Revoking on task host immediately blocks authorization.
    approvalStore.revoke(summary.invocationDigest);
    await expect(ownerHost.authorize(invocation, control)).rejects.toThrow("not admitted");
  } finally {
    hostDb.close();
  }
});

test("remote Docker consent import requires an explicit mode and the primary Control D1", async () => {
  const profileId = "oci-" + "1".repeat(64);
  const pin = basePin(profileId, { approvalMode: "control-consent" });
  const fetcher = { async fetch() { return new Response(null, { status: 503 }); } };
  expect(() => customerRunnerRegistrationsFor({ ...releasePinEnv(),
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([pin]), CUSTOMER_RUNNER_VPC: fetcher,
  } as unknown as CloudflareWorkerEnv)).toThrow("Control D1");
  const { db } = await seedD1();
  const configured = customerRunnerRegistrationsFor({ ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([pin]), CUSTOMER_RUNNER_VPC: fetcher,
  } as unknown as CloudflareWorkerEnv);
  expect(typeof configured[0]?.authorize).toBe("function");
  expect(() => customerRunnerRegistrationsFor({ ...releasePinEnv(), TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...pin, approvalMode: "auto" }]),
    CUSTOMER_RUNNER_VPC: fetcher,
  } as unknown as CloudflareWorkerEnv)).toThrow("approvalMode");
});

test("live canRunInWorkspace rejects viewer role, suspended members, wrong accounts, and expired pins", async () => {
  const profileId = "oci-" + "e".repeat(64);
  const fetcher = { async fetch() { return new Response("ok"); } };

  // Viewer role must NOT be permitted to run customer OpenTofu tasks.
  {
    const { db } = await seedD1("viewer", "active");
    const [reg] = customerRunnerRegistrationsFor({
      ...releasePinEnv(),
      TAKOSUMI_CONTROL_DB: db,
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([basePin(profileId)]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as unknown as CloudflareWorkerEnv);
    expect(await reg!.canRunInWorkspace(OWNER, WORKSPACE)).toBe(false);
  }

  // Suspended member must NOT be permitted.
  {
    const { db } = await seedD1("owner", "suspended");
    const [reg] = customerRunnerRegistrationsFor({
      ...releasePinEnv(),
      TAKOSUMI_CONTROL_DB: db,
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([basePin(profileId)]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as unknown as CloudflareWorkerEnv);
    expect(await reg!.canRunInWorkspace(OWNER, WORKSPACE)).toBe(false);
  }

  // Active member passes for exact (OWNER, WORKSPACE), uses primary D1 session, and fails for wrong account/workspace or expired pin.
  {
    const { db } = await seedD1("member", "active");
    const sessionConstraints: string[] = [];
    const sessionAwareDb = Object.assign(Object.create(db), {
      withSession(constraint: string) {
        sessionConstraints.push(constraint);
        return db;
      },
    });
    const [reg] = customerRunnerRegistrationsFor({
      ...releasePinEnv(),
      TAKOSUMI_CONTROL_DB: sessionAwareDb,
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([
        basePin(profileId, { expiresAt: Date.now() - 1_000 }),
      ]),
      CUSTOMER_RUNNER_VPC: fetcher,
    } as unknown as CloudflareWorkerEnv);
    expect(await reg!.canRunInWorkspace(OWNER, WORKSPACE)).toBe(true);
    expect(sessionConstraints).toEqual(["first-primary"]);
    expect(await reg!.canRunInWorkspace("tsub_other", WORKSPACE)).toBe(false);
    expect(await reg!.canRunInWorkspace(OWNER, "ws_other")).toBe(false);
    // Expired image pin fails imagePolicy.verify().
    expect(await reg!.imagePolicy.verify(reg!.approved.target)).toEqual({
      imageDigest: IMAGE_DIGEST,
      trusted: false,
      compatible: false,
    });
  }
});

test("deploy/platform/entry-worker.ts fails closed on malformed TAKOSUMI_CUSTOMER_RUNNERS and wires OpenTofuRunOwnerObject", async () => {
  const { resolve } = await import("node:path");
  const built = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../../deploy/platform/entry-worker.ts")],
    target: "browser",
    format: "esm",
    plugins: [
      {
        name: "stub-cloudflare-workers",
        setup(builder) {
          builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "cloudflare:workers",
            namespace: "stub",
          }));
          builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export function waitUntil() {}",
            loader: "js",
          }));
        },
      },
    ],
  });
  expect(built.success).toBe(true);
  const url = `data:text/javascript;base64,${Buffer.from(await built.outputs[0]!.text()).toString("base64")}`;
  const mod = await import(url) as {
    default: { fetch(req: Request, env: unknown): Promise<Response> };
    OpenTofuRunOwnerObject: new (state: unknown, env: unknown) => { env: CloudflareWorkerEnv };
  };

  await expect(
    mod.default.fetch(new Request("https://app.example/healthz"), {
      ...releasePinEnv(),
      TAKOSUMI_CUSTOMER_RUNNERS: "{invalid",
    }),
  ).rejects.toThrow("Invalid TAKOSUMI_CUSTOMER_RUNNERS");

  const profileId = "oci-" + "f".repeat(64);
  const fetcher = { async fetch() { return new Response("ok"); } };
  const owner = new mod.OpenTofuRunOwnerObject(
    { storage: { async get() {}, async put() {}, async delete() {} } },
    {
      ...releasePinEnv(),
      TAKOSUMI_ENABLED_RUNNER_PROFILES: `opentofu-default,${profileId}`,
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([basePin(profileId)]),
      CUSTOMER_RUNNER_VPC: fetcher,
    },
  );
  expect(owner.env.TAKOSUMI_CUSTOMER_RUNNERS).toBeUndefined();
  expect(owner.env.TAKOSUMI_RUNNER_HOST_COMPOSITION?.profiles.map((p) => p.id)).toEqual([profileId]);
  expect(owner.env.TAKOSUMI_RUNNER_HOST_COMPOSITION?.connectionRunners).toHaveLength(1);
});

test("kind: takoform fail-closed validation rejects plaintext tokens, workers.dev outside staging, bad image/egress/secrets, and ephemeralInstance", () => {
  const validProfileId = "oci-" + "1".repeat(64);
  const fetcher = { async fetch() { return new Response("ok"); } };
  const valid = baseTakoformPin(validProfileId);
  const baseSecrets = {
    CUSTOMER_RUNNER_TOKEN_TAKOFORM: TAKOFORM_HOST_TOKEN,
    CUSTOMER_RUNNER_TOKEN_RELAY: TAKOFORM_RELAY_TOKEN,
    CUSTOMER_RUNNER_TOKEN_REGISTRY: TAKOFORM_REGISTRY_AUTH,
    CUSTOMER_RUNNER_TAKOFORM: fetcher,
  };

  const invalidCases: ReadonlyArray<[string, Record<string, unknown>]> = [
    ["unsupported kind", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, kind: "kubernetes" }]), ...baseSecrets }],
    ["plaintext token field rejected", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, token: TAKOFORM_HOST_TOKEN }]), ...baseSecrets }],
    ["plaintext relayToken field rejected", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, relayToken: TAKOFORM_RELAY_TOKEN }]), ...baseSecrets }],
    ["plaintext registryAuthJson field rejected", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, registryAuthJson: TAKOFORM_REGISTRY_AUTH }]), ...baseSecrets }],
    ["ephemeralInstance true rejected", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, ephemeralInstance: true }]), ...baseSecrets }],
    ["ephemeralInstance false rejected as closed key", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, ephemeralInstance: false }]), ...baseSecrets }],
    ["remoteOrigin rejected on takoform entry", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, remoteOrigin: REMOTE_ORIGIN }]), ...baseSecrets }],
    ["hostOrigin rejected on remote entry", { TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...basePin(validProfileId), hostOrigin: TAKOFORM_HOST_ORIGIN }]), CUSTOMER_RUNNER_VPC: fetcher }],
    ["workers.dev hostOrigin banned outside staging", {
      TAKOSUMI_ENVIRONMENT: "production",
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, hostOrigin: "https://takoserver.example.workers.dev" }]),
      ...baseSecrets,
    }],
    ["workers.dev relayOrigin banned outside staging", {
      TAKOSUMI_ENVIRONMENT: "production",
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, relayOrigin: "https://relay.example.workers.dev" }]),
      ...baseSecrets,
    }],
    ["blocked private hostOrigin", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, hostOrigin: "https://127.0.0.1" }]),
      ...baseSecrets,
    }],
    ["blocked metadata hostOrigin", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, hostOrigin: "https://169.254.169.254" }]),
      ...baseSecrets,
    }],
    ["http hostOrigin rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, hostOrigin: "http://host.customer-takoform.net" }]),
      ...baseSecrets,
    }],
    ["tag-only imageRef rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, imageRef: "ghcr.io/takos-inc/runner:latest" }]),
      ...baseSecrets,
    }],
    ["imageRef digest mismatch rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, imageRef: `ghcr.io/takos-inc/runner@sha256:${"0".repeat(64)}` }]),
      ...baseSecrets,
    }],
    ["tokenSecretName missing CUSTOMER_RUNNER_TOKEN_ prefix", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, tokenSecretName: "CLOUDFLARE_API_TOKEN" }]),
      CLOUDFLARE_API_TOKEN: TAKOFORM_HOST_TOKEN,
    }],
    ["tokenSecretName uses fetcher prefix instead of token prefix", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, tokenSecretName: "CUSTOMER_RUNNER_VPC" }]),
      CUSTOMER_RUNNER_VPC: TAKOFORM_HOST_TOKEN,
    }],
    ["missing token secret binding in env", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
    }],
    ["short token secret binding rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_TOKEN_TAKOFORM: "too-short",
    }],
    ["token secret with newline rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_TOKEN_TAKOFORM: "valid_prefix_0123456789\nEvil: 1",
    }],
    ["relayTokenSecretName same as tokenSecretName", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, relayTokenSecretName: "CUSTOMER_RUNNER_TOKEN_TAKOFORM" }]),
      ...baseSecrets,
    }],
    ["relayTokenSecretName value containing host token rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, relayTokenSecretName: "CUSTOMER_RUNNER_TOKEN_RELAY" }]),
      ...baseSecrets,
      CUSTOMER_RUNNER_TOKEN_RELAY: `prefix-${TAKOFORM_HOST_TOKEN}-suffix`,
    }],
    ["registryAuthSecretName invalid JSON rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, registryAuthSecretName: "CUSTOMER_RUNNER_TOKEN_REGISTRY" }]),
      ...baseSecrets,
      CUSTOMER_RUNNER_TOKEN_REGISTRY: JSON.stringify({ bearer: "ok", extra: true }),
    }],
    ["registryAuthSecretName containing host token rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, registryAuthSecretName: "CUSTOMER_RUNNER_TOKEN_REGISTRY" }]),
      ...baseSecrets,
      CUSTOMER_RUNNER_TOKEN_REGISTRY: JSON.stringify({ bearer: TAKOFORM_HOST_TOKEN }),
    }],
    ["serviceBindingName invalid prefix on takoform", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, serviceBindingName: "TAKOSUMI_BILLING" }]),
      ...baseSecrets,
      TAKOSUMI_BILLING: fetcher,
    }],
    ["invalid cpu rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, cpu: 3 }]),
      ...baseSecrets,
    }],
    ["memoryMb out of bounds rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, memoryMb: 64 }]),
      ...baseSecrets,
    }],
    ["diskMb out of bounds rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, diskMb: 32_768 }]),
      ...baseSecrets,
    }],
    ["shutdownGraceSeconds out of bounds rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, shutdownGraceSeconds: 2 }]),
      ...baseSecrets,
    }],
    ["egress none rejected for OpenTofu runner", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "none" }]),
      ...baseSecrets,
    }],
    ["egress allowlist without egressAllowlist rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "allowlist" }]),
      ...baseSecrets,
    }],
    ["egress allowlist empty array rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "allowlist", egressAllowlist: [] }]),
      ...baseSecrets,
    }],
    ["egressAllowlist rejected when egress is internet", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "internet", egressAllowlist: ["api.cloudflare.com"] }]),
      ...baseSecrets,
    }],
    ["egressAllowlist private IP rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "allowlist", egressAllowlist: ["10.0.0.1"] }]),
      ...baseSecrets,
    }],
    ["egressAllowlist metadata CIDR rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "allowlist", egressAllowlist: ["169.254.169.254/32"] }]),
      ...baseSecrets,
    }],
    ["egressAllowlist wildcard hostname rejected", {
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([{ ...valid, egress: "allowlist", egressAllowlist: ["*.cloudflare.com"] }]),
      ...baseSecrets,
    }],
  ];

  for (const [label, raw] of invalidCases) {
    expect(
      () => composeTakoserverHostedWorkerEnv({ ...releasePinEnv(), ...raw } as unknown as CloudflareWorkerEnv),
      label,
    ).toThrow();
  }

  // Prototype-inherited secret binding must NOT satisfy tokenSecretName.
  const inheritedSecret = Object.assign(
    Object.create({ CUSTOMER_RUNNER_TOKEN_TAKOFORM: TAKOFORM_HOST_TOKEN }),
    { ...releasePinEnv(), TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]) },
  );
  expect(() => customerRunnerRegistrationsFor(inheritedSecret)).toThrow("missing from Worker env");

  // Staging explicitly allows *.workers.dev origins and strips all CUSTOMER_RUNNER_TOKEN_* secrets from composed env.
  const stagingEnv = {
    ...releasePinEnv(),
    TAKOSUMI_ENVIRONMENT: "staging",
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([
      baseTakoformPin(validProfileId, {
        hostOrigin: "https://takoserver-next-staging.example.workers.dev",
        relayOrigin: "https://takoserver-relay-staging.example.workers.dev",
        registryAuthSecretName: "CUSTOMER_RUNNER_TOKEN_REGISTRY",
        egress: "allowlist",
        egressAllowlist: ["registry.opentofu.org", "api.cloudflare.com", "1.1.1.1/32"],
      }),
    ]),
    ...baseSecrets,
  } as unknown as CloudflareWorkerEnv;
  const composedStaging = composeTakoserverHostedWorkerEnv(stagingEnv);
  expect(composedStaging.TAKOSUMI_CUSTOMER_RUNNERS).toBeUndefined();
  expect(Reflect.get(composedStaging, "CUSTOMER_RUNNER_TOKEN_TAKOFORM")).toBeUndefined();
  expect(Reflect.get(composedStaging, "CUSTOMER_RUNNER_TOKEN_REGISTRY")).toBeUndefined();
  expect(composedStaging.TAKOSUMI_RUNNER_HOST_COMPOSITION?.profiles.map((p) => p.id)).toEqual([validProfileId]);

  // Post-composition mutation of CUSTOMER_RUNNER_TOKEN_* or TAKOSUMI_ENVIRONMENT fails closed.
  {
    const mutableSecret = {
      ...releasePinEnv(),
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([valid]),
      CUSTOMER_RUNNER_TOKEN_TAKOFORM: TAKOFORM_HOST_TOKEN,
    } as Record<string, unknown>;
    expect(customerRunnerRegistrationsFor(mutableSecret as unknown as CloudflareWorkerEnv)).toHaveLength(1);
    mutableSecret.CUSTOMER_RUNNER_TOKEN_TAKOFORM = "tf_mutated_token_value_0123456789abcdef";
    expect(() => customerRunnerRegistrationsFor(mutableSecret as unknown as CloudflareWorkerEnv)).toThrow("cannot change");
  }
  {
    const mutableEnv = {
      ...releasePinEnv(),
      TAKOSUMI_ENVIRONMENT: "staging",
      TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([
        baseTakoformPin(validProfileId, { hostOrigin: "https://takoserver.example.workers.dev", relayOrigin: undefined }),
      ]),
      CUSTOMER_RUNNER_TOKEN_TAKOFORM: TAKOFORM_HOST_TOKEN,
    } as Record<string, unknown>;
    expect(customerRunnerRegistrationsFor(mutableEnv as unknown as CloudflareWorkerEnv)).toHaveLength(1);
    mutableEnv.TAKOSUMI_ENVIRONMENT = "production";
    expect(() => customerRunnerRegistrationsFor(mutableEnv as unknown as CloudflareWorkerEnv)).toThrow("cannot change");
  }
});

test("composeTakoserverHostedWorkerEnv + OpenTofuRunOwnerObject dispatches kind: takoform Container/2.0.0/ end-to-end", async () => {
  const { db, store } = await seedD1("owner", "active");
  const takoformConnection = {
    id: CONNECTION_ID,
    ownerAccountId: OWNER,
    scope: "personal" as const,
    provider: "takos-inc/edge",
    providerSource: "registry.opentofu.org/takos-inc/edge",
    displayName: "Customer Takoform Edge v2 Host",
    status: "verified" as const,
    materialization: "secret" as const,
    envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"],
    createdAt: TIME,
    updatedAt: TIME,
    verifiedAt: TIME,
    credentialRecipe: { id: "takoform-v1", version: 1, authMode: "token" as const },
    scopeHints: { providerConfig: { endpoint: TAKOFORM_HOST_ORIGIN } },
    credentialVerification: {
      kind: "takosumi.credential-verification@v1" as const,
      verifierId: "takoform/container-v2@v1",
      capabilities: [TAKOFORM_CONTAINER_LAUNCH_CAPABILITY, TAKOFORM_CONTAINER_V2_CAPABILITY],
    },
  };
  await store.putConnection(takoformConnection);

  const target = {
    connectionId: CONNECTION_ID,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: TAKOFORM_EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
  };
  const proposal = await proposeD1CustomerRunner(db, target, {
    canRunInWorkspace: async () => true,
    imagePolicy: {
      standardExecutorId: TAKOFORM_EXECUTOR_ID,
      standardImageDigest: IMAGE_DIGEST,
      label: "Takoform",
      verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: true, compatible: true }),
    },
  });

  // In-memory R2 buckets + DO storage for a full OpenTofuController plan dispatch.
  const makeBucket = () => {
    const objects = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>();
    return {
      objects,
      async get(key: string) {
        const entry = objects.get(key);
        if (!entry) return null;
        const copy = entry.bytes.slice();
        return {
          key,
          size: copy.byteLength,
          etag: "etag-" + key,
          customMetadata: entry.customMetadata,
          body: new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(copy); c.close(); },
          }),
          arrayBuffer: async () => copy.buffer,
          text: async () => new TextDecoder().decode(copy),
        };
      },
      async put(key: string, value: ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array>, opts?: { customMetadata?: Record<string, string> }) {
        let bytes: Uint8Array;
        if (typeof value === "string") bytes = new TextEncoder().encode(value);
        else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value.slice(0));
        else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
        else bytes = new Uint8Array(await new Response(value).arrayBuffer());
        objects.set(key, { bytes, ...(opts?.customMetadata ? { customMetadata: { ...opts.customMetadata } } : {}) });
        return { key, size: bytes.byteLength, etag: "etag-" + key };
      },
      async head(key: string) {
        const entry = objects.get(key);
        return entry ? { key, size: entry.bytes.byteLength, etag: "etag-" + key, customMetadata: entry.customMetadata } : null;
      },
      async delete(key: string | readonly string[]) {
        for (const k of Array.isArray(key) ? key : [key]) objects.delete(k);
      },
      async list() { return { objects: [], truncated: false, delimitedPrefixes: [] }; },
    };
  };

  const sourceBucket = makeBucket();
  const artifactsBucket = makeBucket();
  const stateBucket = makeBucket();
  const planBytes = new TextEncoder().encode("mock-binary-plan");
  const planJsonBytes = new TextEncoder().encode(JSON.stringify({ resource_changes: [] }));
  const planDigest = "sha256:" + createHash("sha256").update(planBytes).digest("hex");

  // Mock Edge v2 Takoform Host + private Container relay behind one CUSTOMER_RUNNER_* Fetcher binding.
  const resources = new Map<string, Record<string, unknown>>();
  const createPayloads: Array<Record<string, unknown>> = [];
  const deleteCalls: string[] = [];
  const observedRelayHeaders: Array<{ auth: string | null; uid: string | null; containerId: string | null }> = [];
  const observedReceivers: string[] = [];
  let tokenActive = true;
  let seq = 0;

  const jsonResp = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const mockHandler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin === TAKOFORM_HOST_ORIGIN) {
      if (url.pathname === "/.well-known/takoform" && request.method === "GET") {
        return jsonResp({
          api: "takoform.com/v1",
          baseUrl: `${TAKOFORM_HOST_ORIGIN}/v1`,
          publicForms: true,
          privateInputs: true,
        });
      }
      if (url.pathname === "/v1/me" && request.method === "GET") {
        if (!tokenActive || request.headers.get("authorization") !== `Bearer ${TAKOFORM_HOST_TOKEN}`) {
          return jsonResp({ type: "https://takoform.com/v1/problems/unauthenticated" }, 401);
        }
        return jsonResp({ principal: "org_customer_tf", actor: "customer-runner" });
      }
      if (url.pathname === "/v1/forms" && request.method === "GET") {
        return jsonResp({
          items: [{ form: TAKOFORM_CONTAINER_FORM_URL, update: true, privateInputs: true, interfaces: [] }],
          nextCursor: null,
        });
      }
      if (request.headers.get("authorization") !== `Bearer ${TAKOFORM_HOST_TOKEN}`) {
        return jsonResp({ type: "https://takoform.com/v1/problems/unauthenticated" }, 401);
      }
      if (url.pathname === "/v1/resources" && request.method === "GET") {
        const ref = url.searchParams.get("clientReference");
        const items = [...resources.values()].filter((r) => !ref || r.clientReference === ref);
        return jsonResp({ items, nextCursor: null });
      }
      if (url.pathname === "/v1/resources" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        createPayloads.push(body);
        const uid = `res_tf_${++seq}`;
        const rec = {
          uid,
          form: body.form,
          name: body.name,
          clientReference: body.clientReference,
          generation: 1,
          phase: "idle",
          spec: body.spec,
          observed: {
            exists: true,
            ready: true,
            exposure: "private",
            activeImageDigest: IMAGE_DIGEST,
          },
          output: { containerId: `ctr_tf_${seq}` },
        };
        resources.set(uid, rec);
        return jsonResp(rec, 201);
      }
      const resMatch = /^\/v1\/resources\/([^/]+)$/u.exec(url.pathname);
      if (resMatch && request.method === "DELETE") {
        const uid = decodeURIComponent(resMatch[1]!);
        deleteCalls.push(uid);
        resources.delete(uid);
        return new Response(null, { status: 204 });
      }
      return jsonResp({ error: "not_found" }, 404);
    }

    if (url.origin === TAKOFORM_RELAY_ORIGIN) {
      observedRelayHeaders.push({
        auth: request.headers.get("authorization"),
        uid: request.headers.get("x-takosumi-resource-uid"),
        containerId: request.headers.get("x-takosumi-container-id"),
      });
      if (url.pathname.endsWith("/healthz")) return jsonResp({ ok: true });
      if (url.pathname.endsWith("/source-archive/restore")) {
        await request.arrayBuffer();
        return jsonResp({ ok: true });
      }
      if (url.pathname.endsWith("/artifacts/tfplan")) {
        return new Response(planBytes, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (url.pathname.endsWith("/artifacts/tfplan-json")) {
        return new Response(planJsonBytes, { status: 200, headers: { "content-type": "application/json" } });
      }
      const runMatch = /^\/v1\/containers\/[^/]+\/runs\/([^/]+)$/u.exec(url.pathname);
      if (runMatch && request.method === "POST") {
        const runId = decodeURIComponent(runMatch[1]!);
        await request.text();
        return jsonResp({
          status: "succeeded",
          planDigest,
          planArtifact: {
            kind: "runner-local",
            ref: `runner-local://${runId}/tfplan`,
            digest: planDigest,
          },
          summary: { add: 1, change: 0, destroy: 0 },
        });
      }
    }
    return new Response("Not Found", { status: 404 });
  };

  const proxyBinding = new Proxy(
    {
      tag: "takoform-vpc-fetcher",
      fetch(this: { tag: string }, request: Request) {
        if (this?.tag !== "takoform-vpc-fetcher") throw new Error("lost fetcher receiver");
        observedReceivers.push(this.tag);
        return mockHandler(request);
      },
    },
    {
      get(obj, prop) {
        if (prop === "bind") throw new Error("RPC proxy .bind must not be accessed");
        return Reflect.get(obj, prop);
      },
    },
  );

  const rawEnv = {
    ...releasePinEnv(),
    TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_ENABLED_RUNNER_PROFILES: `opentofu-default,${proposal.profileId}`,
    R2_SOURCE: sourceBucket as unknown as R2Bucket,
    R2_ARTIFACTS: artifactsBucket as unknown as R2Bucket,
    R2_STATE: stateBucket as unknown as R2Bucket,
    TAKOSUMI_SECRET_STORE_PASSPHRASE: "takoform-env-e2e-passphrase-0123456789",
    RUNNER: {
      idFromName() {
        throw new Error("operator env.RUNNER must never be used for customer Takoform Containers");
      },
      get() {
        throw new Error("operator env.RUNNER must never be used for customer Takoform Containers");
      },
    },
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([
      baseTakoformPin(proposal.profileId, {
        serviceBindingName: "CUSTOMER_RUNNER_TAKOFORM",
        registryAuthSecretName: "CUSTOMER_RUNNER_TOKEN_REGISTRY",
        cpu: 2,
        memoryMb: 2048,
        diskMb: 4096,
        shutdownGraceSeconds: 45,
        egress: "allowlist",
        egressAllowlist: ["registry.opentofu.org", "api.cloudflare.com"],
      }),
    ]),
    CUSTOMER_RUNNER_TOKEN_TAKOFORM: TAKOFORM_HOST_TOKEN,
    CUSTOMER_RUNNER_TOKEN_REGISTRY: TAKOFORM_REGISTRY_AUTH,
    CUSTOMER_RUNNER_TAKOFORM: proxyBinding,
  } as unknown as CloudflareWorkerEnv;

  // 1. API-path composition exposes the Runner Profile, strips secrets, and refuses authorize (no RunOwner).
  const apiEnv = composeTakoserverHostedWorkerEnv(rawEnv);
  expect(apiEnv.TAKOSUMI_CUSTOMER_RUNNERS).toBeUndefined();
  expect(Reflect.get(apiEnv, "CUSTOMER_RUNNER_TOKEN_TAKOFORM")).toBeUndefined();
  expect(Reflect.get(apiEnv, "CUSTOMER_RUNNER_TOKEN_REGISTRY")).toBeUndefined();
  const apiOptions = deployControlServiceOptions(apiEnv);
  const apiExecutors = await resolveD1RunnerExecutors(db, apiOptions);
  const apiRunner = apiExecutors.get(TAKOFORM_EXECUTOR_ID);
  expect(apiRunner).toBeDefined();
  expect(apiRunner!.computeProvider).toBe("customer");
  expect(await apiRunner!.connectionTarget!(apiOptions.runnerProfiles[1]!, WORKSPACE)).toBe(
    takoformConnection.displayName,
  );

  // 2. OpenTofuRunOwnerObject binds RunOwner storage and executes a full plan run via Container/2.0.0/.
  const values = new Map<string, unknown>();
  const memory = {
    async get<T>(key: string) { return values.get(key) as T | undefined; },
    async put<T>(key: string, value: T) { values.set(key, value); },
    async delete(key: string) { return values.delete(key); },
  };
  const storage = {
    ...memory,
    async transaction<T>(fn: (tx: typeof memory) => Promise<T>) { return fn(memory); },
    async sync() {},
  };
  const owner = new OpenTofuRunOwnerObject({ storage } as never, rawEnv as never);
  expect(Reflect.get(owner.env, "CUSTOMER_RUNNER_TOKEN_TAKOFORM")).toBeUndefined();
  const ownerOptions = deployControlServiceOptions(owner.env);
  const ownerExecutors = await resolveD1RunnerExecutors(db, ownerOptions);

  const ownershipStore = new D1AppOwnershipStore(db, store);
  const { capsule, snapshot } = await seedCapsuleModel(store, {
    workspaceId: WORKSPACE,
    environment: "preview",
    requiredProviders: [],
    installConfig: { runnerId: proposal.profileId },
  });
  const sourceArchiveBytes = new TextEncoder().encode("mock-source-archive");
  const sourceArchiveDigest = "sha256:" + createHash("sha256").update(sourceArchiveBytes).digest("hex");
  await store.putSourceSnapshot({
    ...snapshot,
    archiveDigest: sourceArchiveDigest,
    archiveSizeBytes: sourceArchiveBytes.byteLength,
  });
  await sourceBucket.put(snapshot.archiveRef.replace(/^r2:\/\/[^/]+\//u, ""), sourceArchiveBytes, {
    customMetadata: { "takosumi-content-digest": sourceArchiveDigest },
  });
  await ownershipStore.initializeOwnershipIfMissing({
    capsuleId: capsule.id,
    ownerAccountId: OWNER,
    ownershipEpoch: 1,
    managementState: "active",
    managementEpoch: 1,
    storageRoot: "apps/" + capsule.id,
  });

  const controller = new OpenTofuController({
    store,
    appOwnership: ownershipStore,
    runnerProfiles: ownerOptions.runnerProfiles,
    runnerExecutors: ownerExecutors,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: authority,
    enqueueRun: async () => {},
  });

  const { planRun } = await controller.createCapsulePlan(capsule.id, { actor: OWNER });
  await storage.put("run", {
    kind: "takosumi.opentofu-run-owner@v1",
    workspaceId: WORKSPACE,
    runId: planRun.id,
    status: "running",
  });
  const finished = await controller.runQueuedPlan(planRun.id);
  expect(finished.status).toBe("succeeded");

  // Verify exact Container/2.0.0/ create payload, zero Host token leak, and clean DELETE teardown.
  expect(createPayloads).toHaveLength(1);
  expect(deleteCalls).toHaveLength(1);
  expect(resources.size).toBe(0);
  expect(observedReceivers.length).toBeGreaterThan(0);
  const createdSpec = createPayloads[0]!.spec as Record<string, unknown>;
  expect(createdSpec.image).toBe(TAKOFORM_IMAGE_REF);
  expect(createdSpec.exposure).toBe("private");
  expect(createdSpec.ephemeralInstance).toBe(false);
  expect(createdSpec.cpu).toBe(2);
  expect(createdSpec.memoryMb).toBe(2048);
  expect(createdSpec.diskMb).toBe(4096);
  expect(createdSpec.shutdownGraceSeconds).toBe(45);
  expect(createdSpec.egress).toBe("allowlist");
  expect(createdSpec.egressAllowlist).toEqual(["api.cloudflare.com", "registry.opentofu.org"]);
  expect(createdSpec.registryAuthSecret).toBe("RUNNER_REGISTRY_AUTH");
  expect(JSON.stringify(createPayloads[0])).not.toContain(TAKOFORM_HOST_TOKEN);
  expect(observedRelayHeaders.length).toBeGreaterThan(0);
  for (const h of observedRelayHeaders) {
    expect(h.auth).toMatch(/^Bearer rtk_[a-f0-9]{64}$/);
    expect(h.auth).not.toContain(TAKOFORM_HOST_TOKEN);
  }
  expect(StateArtifactCrypto.fromEnv(owner.env)).toBeDefined();
  expect([...artifactsBucket.objects.keys()].some((k) => k.endsWith(".enc"))).toBe(true);

  // 3. Revoked Host token fails closed in authorize() before any container launch.
  tokenActive = false;
  const ownerHost = owner.env.TAKOSUMI_RUNNER_HOST_COMPOSITION!.connectionRunners![0]!.host;
  const revokedInvocation = {
    ...target,
    capsuleId: capsule.id,
    planRunId: "plan_revoked",
    runId: "plan_revoked",
    requestedBy: OWNER,
    phase: "plan" as const,
    profileId: proposal.profileId,
    connectionRevision: await stableJsonDigest(takoformConnection),
  };
  await storage.put("run", {
    kind: "takosumi.opentofu-run-owner@v1",
    workspaceId: WORKSPACE,
    runId: revokedInvocation.runId,
    status: "running",
  });
  await expect(
    ownerHost.authorize(revokedInvocation, {
      runLease: { runId: revokedInvocation.runId, leaseToken: "lease_revoked" },
    }),
  ).rejects.toThrow("not admitted");

  // 4. Omitting serviceBindingName defaults to public HTTPS fetch cleanly.
  const publicEnv = {
    ...releasePinEnv(),
    TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CUSTOMER_RUNNERS: JSON.stringify([baseTakoformPin(proposal.profileId)]),
    CUSTOMER_RUNNER_TOKEN_TAKOFORM: TAKOFORM_HOST_TOKEN,
  } as unknown as CloudflareWorkerEnv;
  const publicComposed = composeTakoserverHostedWorkerEnv(publicEnv);
  expect(publicComposed.TAKOSUMI_RUNNER_HOST_COMPOSITION?.profiles.map((p) => p.id)).toEqual([
    proposal.profileId,
  ]);
  // Deployment-only connection (missing runner.oci.launch) is withheld by launchVerifier.
  await store.putConnection({
    ...takoformConnection,
    credentialVerification: {
      kind: "takosumi.credential-verification@v1",
      verifierId: "takoform/deploy-only@v1",
      capabilities: ["takoform.deploy"],
    },
  });
  expect(
    await publicComposed.TAKOSUMI_RUNNER_HOST_COMPOSITION!.connectionRunners![0]!.host.launchVerifier!.verify(),
  ).toBe(false);
});
