import { expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { createRunnerTaskApprovalStore } from "../../../deploy/node-postgres/src/runner-task-approvals.ts";
import { runnerTaskHandler } from "../../../deploy/node-postgres/src/runner-task-host.ts";
import {
  composeTakoserverHostedWorkerEnv,
  OpenTofuRunOwnerObject,
} from "../../../deploy/platform/takoserver_hosted_worker.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import {
  customerRunnerRegistrationsFor,
  type CustomerRunnerEnvPin,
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
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority } from "../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";

const OWNER = "tsub_owner_1";
const WORKSPACE = "ws_customer_1";
const CONNECTION_ID = "conn_customer_1";
const EXECUTOR_ID = "docker.customer_1";
const IMAGE_DIGEST = authority.executorArtifact.digest;
const REMOTE_ORIGIN = "https://runner-host.internal.example";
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

function basePin(profileId: string, overrides: Partial<CustomerRunnerEnvPin> = {}): CustomerRunnerEnvPin {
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
