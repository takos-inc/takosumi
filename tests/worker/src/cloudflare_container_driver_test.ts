import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract/connections";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import {
  applyExpectedGuardFromPlanRun,
  createDefaultRunnerProfiles,
  OpenTofuController,
} from "../../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import {
  CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY,
  CLOUDFLARE_CONTAINERS_API_CAPABILITY,
  normalizeCloudflareApiBase,
  qualifyCloudflareContainerConnection,
  validateCloudflareContainerConnection,
  verifyCloudflareContainerLaunchToken,
} from "../../../providers/cloudflare/container-launch.ts";
import { CLOUDFLARE_ACCOUNT_WORKERS_SUBDOMAIN_CAPABILITY } from "../../../providers/cloudflare/connection-verification.ts";
import type { CloudflareWorkerEnv, R2Bucket } from "../../../worker/src/bindings.ts";
import {
  CloudflareContainerDriverError,
  cloudflareCustomerContainerLauncher,
  cloudflareCustomerRunnerComposition,
  createCloudflareContainerDriver,
} from "../../../worker/src/cloudflare_container_driver.ts";
import {
  d1ConnectionRunnerComposition,
  proposeD1CustomerRunner,
  resolveD1RunnerExecutors,
  type D1RunnerRegistration,
} from "../../../worker/src/d1_connection_runner.ts";
import { deployControlServiceOptions } from "../../../worker/src/deploy_control_seam.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../worker/src/d1_opentofu_store.ts";
import {
  acquireControlD1MaintenanceFence,
  releaseControlD1MaintenanceFence,
} from "../../../worker/src/d1_schema_maintenance.ts";
import { runOwnerReceiptContext } from "../../../worker/src/run_owner_receipts.ts";
import { StateArtifactCrypto } from "../../../worker/src/state_crypto.ts";
import {
  fakeProviderVault,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority,
  seedCapsuleModel,
} from "../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";

const OWNER = "tsub_cf_customer_1";
const WORKSPACE = "ws_cf_customer_1";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const OTHER_ACCOUNT_ID = "fedcba9876543210fedcba9876543210";
const SUBDOMAIN = "customer-workers-sub";
const APPLICATION_ID = "takosumi-customer-runner";
const EXECUTOR_ID = "cloudflare.customer_containers";
const IMAGE_DIGEST = authority.executorArtifact.digest;
const RELAY_ORIGIN = "https://runner-relay.customer.example";
const CUSTOMER_API_TOKEN = "cf_secret_account_token_never_expose_0123456789";
const PASSPHRASE = "customer-container-test-passphrase-0123456789";
const TIME = "2026-12-22T00:00:00.000Z";

function sha256(bytes: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function makeConnection(options?: {
  readonly accountId?: string;
  readonly subdomain?: string;
  readonly capabilities?: readonly string[];
  readonly status?: ProviderConnection["status"];
  readonly kind?: ProviderConnection["kind"];
  readonly expiresAt?: string;
}): ProviderConnection {
  const accountId = options?.accountId ?? ACCOUNT_ID;
  const subdomain = options?.subdomain ?? SUBDOMAIN;
  return {
    id: "conn_cf_containers_1",
    ownerAccountId: OWNER,
    scope: "personal",
    provider: "cloudflare/cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    displayName: "Customer Cloudflare Account",
    status: options?.status ?? "verified",
    ...(options?.kind ? { kind: options.kind } : {}),
    materialization: "secret",
    envNames: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
    createdAt: TIME,
    updatedAt: TIME,
    verifiedAt: TIME,
    ...(options?.expiresAt ? { expiresAt: options.expiresAt } : {}),
    scopeHints: {
      providerSettings: { accountId, workersSubdomain: subdomain },
      moduleInputDefaults: {
        cloudflare_account_id: accountId,
        cloudflare_workers_subdomain: subdomain,
      },
    },
    credentialVerification: {
      kind: "takosumi.credential-verification@v1",
      verifierId: "cloudflare/containers-launch@v1",
      capabilities: options?.capabilities ?? [
        CLOUDFLARE_ACCOUNT_WORKERS_SUBDOMAIN_CAPABILITY,
        CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY,
        CLOUDFLARE_CONTAINERS_API_CAPABILITY,
      ],
    },
  };
}

class MemoryR2Bucket {
  readonly objects = new Map<
    string,
    { readonly bytes: Uint8Array; readonly customMetadata?: Record<string, string> }
  >();

  async get(key: string) {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const copy = entry.bytes.slice();
    return {
      key,
      size: copy.byteLength,
      etag: "etag-" + key,
      customMetadata: entry.customMetadata,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      arrayBuffer: async () => copy.buffer,
      text: async () => new TextDecoder().decode(copy),
    };
  }

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array>,
    options?: { readonly customMetadata?: Record<string, string> },
  ) {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    } else {
      bytes = new Uint8Array(await new Response(value).arrayBuffer());
    }
    this.objects.set(key, {
      bytes,
      ...(options?.customMetadata ? { customMetadata: { ...options.customMetadata } } : {}),
    });
    return { key, size: bytes.byteLength, etag: "etag-" + key };
  }

  async head(key: string) {
    const entry = this.objects.get(key);
    return entry
      ? { key, size: entry.bytes.byteLength, etag: "etag-" + key, customMetadata: entry.customMetadata }
      : null;
  }

  async delete(key: string | string[]) {
    for (const item of Array.isArray(key) ? key : [key]) this.objects.delete(item);
  }
}

class MemoryDoStorage {
  readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }

  async transaction<T>(fn: (tx: MemoryDoStorage) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async sync(): Promise<void> {}
}

interface MockContainerInstance {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly image_digest: string;
  readonly relay_token: string;
  readonly metadata: Record<string, unknown>;
}

function createMockCloudflareContainers(options?: {
  readonly tokenStatus?: "active" | "disabled" | "401";
  readonly accountStatus?: 200 | 403;
  readonly containersStatus?: 200 | 403;
  readonly loseLaunchReply?: boolean;
  readonly createStatus?: number;
  readonly omitCreateId?: boolean;
  readonly tamperImageDigest?: string;
  readonly tamperMetadata?: Record<string, unknown>;
  readonly reuseAccountTokenAsRelay?: boolean;
  readonly failDelete?: boolean;
  readonly failSubmit?: boolean;
  readonly failRelayWithSecret?: boolean;
}) {
  const instances = new Map<string, MockContainerInstance>();
  const retiredIds: string[] = [];
  const apiCalls: string[] = [];
  const relayCalls: Array<{ path: string; method: string; headers: Record<string, string> }> = [];
  const relayBodies: string[] = [];
  let launchCounter = 0;

  const planBytes = new TextEncoder().encode("mock-opentofu-plan-binary-v1");
  const planDigest = sha256(planBytes);
  const appliedStateBytes = new TextEncoder().encode(
    JSON.stringify({ version: 4, lineage: "cf-customer-lineage", serial: 1, resources: [{ type: "null_resource" }] }),
  );
  const appliedStateDigest = sha256(appliedStateBytes);
  const destroyPlanBytes = new TextEncoder().encode("mock-opentofu-destroy-plan-binary-v1");
  const destroyPlanDigest = sha256(destroyPlanBytes);
  const destroyedStateBytes = new TextEncoder().encode(
    JSON.stringify({ version: 4, lineage: "cf-customer-lineage", serial: 2, resources: [] }),
  );
  const destroyedStateDigest = sha256(destroyedStateBytes);
  const guestArtifacts = new Map<string, Uint8Array>();
  let restoredStateMetadata: { lineage: string; serial: number } | null = null;

  const apiFetch = async (input: Request | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = init?.method ?? (typeof input === "string" ? "GET" : input.method);
    const headers = new Headers(init?.headers ?? (typeof input === "string" ? undefined : input.headers));
    apiCalls.push(`${method} ${url.pathname}${url.search}`);
    const auth = headers.get("authorization");
    if (auth !== `Bearer ${CUSTOMER_API_TOKEN}`) {
      return Response.json({ success: false, errors: [{ code: 10000, message: "unauthorized" }] }, { status: 401 });
    }

    if (method === "GET" && url.pathname === "/client/v4/user/tokens/verify") {
      if (options?.tokenStatus === "401") {
        return Response.json({ success: false }, { status: 401 });
      }
      return Response.json({
        success: true,
        result: { status: options?.tokenStatus ?? "active" },
      });
    }

    if (method === "GET" && url.pathname === `/client/v4/accounts/${ACCOUNT_ID}`) {
      if (options?.accountStatus === 403) {
        return Response.json({ success: false }, { status: 403 });
      }
      return Response.json({ success: true, result: { id: ACCOUNT_ID } });
    }

    if (method === "GET" && url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`) {
      return Response.json({ success: true, result: { subdomain: SUBDOMAIN } });
    }

    if (method === "GET" && url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/containers/applications`) {
      if (options?.containersStatus === 403) {
        return Response.json({ success: false, errors: [{ code: 10000, message: "forbidden" }] }, { status: 403 });
      }
      return Response.json({ success: true, result: [{ id: APPLICATION_ID }] });
    }

    if (
      method === "GET" &&
      url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/containers/applications/${APPLICATION_ID}`
    ) {
      if (options?.containersStatus === 403) {
        return Response.json({ success: false, errors: [{ code: 10000, message: "forbidden" }] }, { status: 403 });
      }
      return Response.json({ success: true, result: { id: APPLICATION_ID } });
    }

    const instancesPath = `/client/v4/accounts/${ACCOUNT_ID}/containers/applications/${APPLICATION_ID}/instances`;
    if (method === "GET" && url.pathname === instancesPath) {
      const filterName = url.searchParams.get("name");
      const found = [...instances.values()].filter((item) => !filterName || item.name === filterName);
      return Response.json({ success: true, result: found });
    }

    if (method === "POST" && url.pathname === instancesPath) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        name: string;
        image_digest: string;
        metadata: Record<string, unknown>;
      };
      launchCounter++;
      const id = `cfinst_${launchCounter}`;
      const record: MockContainerInstance = {
        id,
        name: body.name,
        status: "running",
        image_digest: options?.tamperImageDigest ?? body.image_digest,
        relay_token: options?.reuseAccountTokenAsRelay
          ? CUSTOMER_API_TOKEN
          : `cf_relay_ephemeral_token_${launchCounter}_${"x".repeat(24)}`,
        metadata: options?.tamperMetadata ?? body.metadata,
      };
      instances.set(id, record);
      if (options?.loseLaunchReply) {
        throw new Error(`network dropped while carrying ${CUSTOMER_API_TOKEN}`);
      }
      if (options?.createStatus !== undefined) {
        return Response.json(
          { success: false, errors: [{ code: 10001, message: "request timeout" }] },
          { status: options.createStatus },
        );
      }
      if (options?.omitCreateId) {
        const { id: _omitted, ...withoutId } = record;
        return Response.json({ success: true, result: withoutId }, { status: 201 });
      }
      return Response.json({ success: true, result: record }, { status: 201 });
    }

    if (method === "DELETE" && url.pathname.startsWith(instancesPath + "/")) {
      const id = decodeURIComponent(url.pathname.slice(instancesPath.length + 1));
      if (options?.failDelete) {
        return Response.json({ success: false }, { status: 500 });
      }
      retiredIds.push(id);
      instances.delete(id);
      return new Response(null, { status: 204 });
    }

    return Response.json({ success: false }, { status: 404 });
  };

  const relayFetch = {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const headerMap: Record<string, string> = {};
      request.headers.forEach((v, k) => {
        headerMap[k] = v;
      });
      const prefix = "/v1/instances/";
      if (!url.pathname.startsWith(prefix)) return new Response(null, { status: 404 });
      const rest = url.pathname.slice(prefix.length);
      const slash = rest.indexOf("/");
      const instanceId = decodeURIComponent(rest.slice(0, slash));
      const innerPath = rest.slice(slash);
      relayCalls.push({ path: innerPath, method: request.method, headers: headerMap });

      const instance = instances.get(instanceId);
      if (!instance || headerMap.authorization !== `Bearer ${instance.relay_token}`) {
        return new Response(null, { status: 403 });
      }
      if (options?.failRelayWithSecret && innerPath.startsWith("/runs/")) {
        throw new Error(`socket reset with bearer ${instance.relay_token} and ${CUSTOMER_API_TOKEN}`);
      }
      if (innerPath === "/healthz") {
        return Response.json({ ok: true });
      }

      const runMatch = /^\/runs\/([^/]+)(\/.*)?$/.exec(innerPath);
      if (!runMatch) return new Response(null, { status: 404 });
      const runId = runMatch[1]!;
      const suffix = runMatch[2] ?? "";

      if (request.method === "PUT" && suffix) {
        const bytes = new Uint8Array(await request.arrayBuffer());
        guestArtifacts.set(`${runId}${suffix}`, bytes);
        if (suffix === "/artifacts/tfstate") {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { lineage?: string; serial?: number };
          restoredStateMetadata = {
            lineage: typeof parsed.lineage === "string" ? parsed.lineage : "",
            serial: typeof parsed.serial === "number" ? parsed.serial : 0,
          };
        }
        return Response.json({ ok: true });
      }
      if (request.method === "POST" && suffix === "/plan-state-metadata") {
        await request.text();
        return Response.json(restoredStateMetadata ?? { lineage: "", serial: 0 });
      }
      if (request.method === "GET" && suffix === "/artifacts/tfplan") {
        const bytes = guestArtifacts.get(`${runId}/out-tfplan`) ?? planBytes;
        return new Response(bytes);
      }
      if (request.method === "GET" && suffix === "/artifacts/tfstate") {
        const bytes = guestArtifacts.get(`${runId}/out-tfstate`) ?? appliedStateBytes;
        return new Response(bytes);
      }
      if (request.method === "POST" && suffix === "") {
        const text = await request.text();
        relayBodies.push(text);
        if (options?.failSubmit) {
          throw new Error("simulated container crash mid-apply");
        }
        const envelope = JSON.parse(text) as { action: "plan" | "apply" | "destroy"; request: { planRun: { operation: string } } };
        if (envelope.action === "plan") {
          const isDestroy = envelope.request.planRun.operation === "destroy";
          const bytes = isDestroy ? destroyPlanBytes : planBytes;
          const digest = isDestroy ? destroyPlanDigest : planDigest;
          guestArtifacts.set(`${runId}/out-tfplan`, bytes);
          return Response.json({
            status: "succeeded",
            planDigest: digest,
            planArtifact: {
              kind: "runner-local",
              ref: `runner-local://${runId}/tfplan`,
              digest,
            },
            summary: { add: isDestroy ? 0 : 1, change: 0, destroy: isDestroy ? 1 : 0 },
          });
        }
        if (envelope.action === "apply") {
          guestArtifacts.set(`${runId}/out-tfstate`, appliedStateBytes);
          return Response.json({
            status: "succeeded",
            stateDigest: appliedStateDigest,
            stateArtifact: {
              kind: "runner-local",
              ref: `runner-local://${runId}/tfstate`,
              digest: appliedStateDigest,
            },
            outputs: { result: { value: "applied-on-customer-cf", sensitive: false } },
          });
        }
        if (envelope.action === "destroy") {
          guestArtifacts.set(`${runId}/out-tfstate`, destroyedStateBytes);
          return Response.json({
            status: "succeeded",
            stateDigest: destroyedStateDigest,
            stateArtifact: {
              kind: "runner-local",
              ref: `runner-local://${runId}/tfstate`,
              digest: destroyedStateDigest,
            },
          });
        }
      }
      return new Response(null, { status: 404 });
    },
  };

  return {
    instances,
    retiredIds,
    apiCalls,
    relayCalls,
    relayBodies,
    guestArtifacts,
    planBytes,
    planDigest,
    appliedStateBytes,
    appliedStateDigest,
    destroyedStateBytes,
    destroyedStateDigest,
    apiFetch,
    relayFetch,
    launchCount: () => launchCounter,
  };
}

test("Cloudflare container qualification rejects deployment-only connections/tokens, wrong accounts, and inactive tokens without leaking secrets", async () => {
  // 1. Deployment-only connection (missing runner.oci.launch) rejected statically with 0 API calls.
  const deployOnly = makeConnection({
    capabilities: [CLOUDFLARE_ACCOUNT_WORKERS_SUBDOMAIN_CAPABILITY],
  });
  expect(validateCloudflareContainerConnection(deployOnly, ACCOUNT_ID)).toEqual({
    ok: false,
    reason: "deployment_only_connection",
  });
  let calls = 0;
  const staticReject = await qualifyCloudflareContainerConnection({
    connection: deployOnly,
    token: CUSTOMER_API_TOKEN,
    expectedAccountId: ACCOUNT_ID,
    fetch: async () => {
      calls++;
      return new Response();
    },
  });
  expect(staticReject).toEqual({ ok: false, reason: "deployment_only_connection" });
  expect(calls).toBe(0);

  // 2. Wrong account, operator connection, and expired connection rejected statically.
  expect(validateCloudflareContainerConnection(makeConnection(), OTHER_ACCOUNT_ID)).toEqual({
    ok: false,
    reason: "account_mismatch",
  });
  expect(validateCloudflareContainerConnection(makeConnection({ kind: "operator" }), ACCOUNT_ID)).toEqual({
    ok: false,
    reason: "connection_invalid",
  });
  expect(
    validateCloudflareContainerConnection(
      makeConnection({ expiresAt: "2020-01-01T00:00:00.000Z" }),
      ACCOUNT_ID,
    ),
  ).toEqual({ ok: false, reason: "connection_invalid" });

  // 3. Deployment-only token (account + Workers OK, /containers/applications -> 403) fails closed.
  const noContainers = createMockCloudflareContainers({ containersStatus: 403 });
  const containerDenied = await verifyCloudflareContainerLaunchToken({
    token: CUSTOMER_API_TOKEN,
    accountId: ACCOUNT_ID,
    fetch: noContainers.apiFetch,
  });
  expect(containerDenied).toEqual({ ok: false, reason: "containers_permission_missing" });
  expect(JSON.stringify(containerDenied)).not.toContain(CUSTOMER_API_TOKEN);

  // 4. Inactive / revoked token and cross-account token fail closed.
  const inactive = createMockCloudflareContainers({ tokenStatus: "disabled" });
  expect(
    await verifyCloudflareContainerLaunchToken({
      token: CUSTOMER_API_TOKEN,
      accountId: ACCOUNT_ID,
      fetch: inactive.apiFetch,
    }),
  ).toEqual({ ok: false, reason: "token_inactive" });

  const wrongAcct = createMockCloudflareContainers({ accountStatus: 403 });
  expect(
    await verifyCloudflareContainerLaunchToken({
      token: CUSTOMER_API_TOKEN,
      accountId: ACCOUNT_ID,
      fetch: wrongAcct.apiFetch,
    }),
  ).toEqual({ ok: false, reason: "account_mismatch" });

  // 5. Full qualified connection + token succeeds with exact capabilities (both account-level and app-pinned).
  const okMock = createMockCloudflareContainers();
  const qualified = await qualifyCloudflareContainerConnection({
    connection: makeConnection(),
    token: CUSTOMER_API_TOKEN,
    expectedAccountId: ACCOUNT_ID,
    applicationId: APPLICATION_ID,
    fetch: okMock.apiFetch,
  });
  expect(qualified).toEqual({
    ok: true,
    accountId: ACCOUNT_ID,
    workersSubdomain: SUBDOMAIN,
    capabilities: [CLOUDFLARE_CONTAINER_LAUNCH_CAPABILITY, CLOUDFLARE_CONTAINERS_API_CAPABILITY],
  });

  // 6. Non-existent applicationId and HTTP 302 redirects fail closed without leaking secrets.
  expect(
    await qualifyCloudflareContainerConnection({
      connection: makeConnection(),
      token: CUSTOMER_API_TOKEN,
      expectedAccountId: ACCOUNT_ID,
      applicationId: "nonexistent-app",
      fetch: okMock.apiFetch,
    }),
  ).toEqual({ ok: false, reason: "containers_permission_missing" });

  expect(
    await verifyCloudflareContainerLaunchToken({
      token: CUSTOMER_API_TOKEN,
      accountId: ACCOUNT_ID,
      fetch: async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    }),
  ).toEqual({ ok: false, reason: "probe_unavailable" });
});

test("customer Cloudflare Containers executes Plan -> Apply -> Destroy with encrypted State, zero operator billing, and full cleanup", async () => {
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
  const ownership = new D1AppOwnershipStore(db, store);
  const connection = makeConnection();
  await store.putConnection(connection);

  const mock = createMockCloudflareContainers();
  const r2Artifacts = new MemoryR2Bucket();
  const r2State = new MemoryR2Bucket();
  const r2Source = new MemoryR2Bucket();
  const env = {
    TAKOSUMI_CONTROL_DB: db,
    R2_ARTIFACTS: r2Artifacts as unknown as R2Bucket,
    R2_STATE: r2State as unknown as R2Bucket,
    R2_SOURCE: r2Source as unknown as R2Bucket,
    TAKOSUMI_SECRET_STORE_PASSPHRASE: PASSPHRASE,
    TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS: "1",
    // Poison the operator's OpenTofuRunnerObject binding so any accidental mix-up fails immediately.
    RUNNER: {
      idFromName() {
        throw new Error("operator OpenTofuRunnerObject must never be used for customer Cloudflare Containers");
      },
      get() {
        throw new Error("operator OpenTofuRunnerObject must never be used for customer Cloudflare Containers");
      },
    },
  } as unknown as CloudflareWorkerEnv;

  const target = {
    connectionId: connection.id,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
  };
  const connectionRevision = await stableJsonDigest(connection);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision: connectionRevision })).slice(7);

  const runStorages = new Map<string, MemoryDoStorage>();
  const contextForRun = async (runId: string) => {
    let storage = runStorages.get(runId);
    if (!storage) {
      storage = new MemoryDoStorage();
      await storage.put("run", {
        kind: "takosumi.opentofu-run-owner@v1",
        workspaceId: WORKSPACE,
        runId,
        status: "running",
      });
      runStorages.set(runId, storage);
    }
    return runOwnerReceiptContext(storage as never, WORKSPACE, runId);
  };

  const imagePolicy = {
    standardExecutorId: EXECUTOR_ID,
    standardImageDigest: IMAGE_DIGEST,
    label: "Cloudflare Containers",
    verify: async (candidate: typeof target) => ({
      imageDigest: candidate.imageDigest,
      trusted: candidate.imageDigest === IMAGE_DIGEST,
      compatible: true,
    }),
  };

  const { withIsolatedRunner } = cloudflareCustomerContainerLauncher(env, {
    accountId: ACCOUNT_ID,
    applicationId: APPLICATION_ID,
    profileId,
    imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN,
    imagePolicy,
    contextForRun,
    resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
    apiFetch: mock.apiFetch,
    relayFetch: mock.relayFetch,
  });

  let approvalSeq = 0;
  const registration: D1RunnerRegistration = {
    target,
    profile: { ...createDefaultRunnerProfiles(1)[0]!, executionEvidenceAuthority: authority },
    host: {
      imagePolicy,
      canRunInWorkspace: async (account, workspace) => account === OWNER && workspace === WORKSPACE,
      authorize: async () => ({
        executionApproved: true,
        spendingApproved: true,
        approvalId: `cf-appr-${++approvalSeq}`,
        expiresAt: Date.now() + 120_000,
      }),
      withIsolatedRunner,
    },
  };

  const composition = await d1ConnectionRunnerComposition(db, [registration]);
  expect(composition.profiles).toHaveLength(1);
  expect(composition.profiles[0]!.id).toBe(profileId);
  const composedRunner = composition.executors!.get(EXECUTOR_ID)!;
  expect(composedRunner.computeProvider).toBe("customer");

  const { capsule, snapshot } = await seedCapsuleModel(store, {
    workspaceId: WORKSPACE,
    environment: "preview",
    requiredProviders: [],
    installConfig: { runnerId: profileId },
  });
  const sourceArchiveBytes = new TextEncoder().encode("mock-source-archive-tar-zst");
  const sourceArchiveDigest = sha256(sourceArchiveBytes);
  await store.putSourceSnapshot({
    ...snapshot,
    archiveDigest: sourceArchiveDigest,
    archiveSizeBytes: sourceArchiveBytes.byteLength,
  });
  await r2Source.put(snapshot.archiveRef.replace(/^r2:\/\/[^/]+\//, ""), sourceArchiveBytes, {
    customMetadata: { "takosumi-content-digest": sourceArchiveDigest },
  });
  await ownership.initializeOwnershipIfMissing({
    capsuleId: capsule.id,
    ownerAccountId: OWNER,
    ownershipEpoch: 1,
    managementState: "active",
    managementEpoch: 1,
    storageRoot: "apps/" + capsule.id,
  });

  // Track official operator compute billing: customer compute must have selfManaged=true,
  // 0 USD compute rating/capture, and 0 runner_request_observations rows.
  const observedEstimatedUsdMicros: number[] = [];
  const observedCapturedUsdMicros: number[] = [];
  const controller = new OpenTofuController({
    store,
    appOwnership: ownership,
    runnerProfiles: [...createDefaultRunnerProfiles(1), ...composition.profiles],
    runnerExecutors: composition.executors,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: authority,
    billingEnforcementRequired: true,
    showbackRater: {
      async ratePlan() {
        return { ratingStatus: "unrated", usdMicros: 0 };
      },
      async rateUsage() {
        return { ratingStatus: "unrated", usdMicros: 0 };
      },
    } as never,
    billingEnforcement: {
      async reservePlanBilling(ctx: { estimatedUsdMicros: number }) {
        observedEstimatedUsdMicros.push(ctx.estimatedUsdMicros);
        return { reasons: [] };
      },
      async assertReservationSatisfied() {
        return { reasons: [] };
      },
      async captureRunBilling(ctx: { usdMicros?: number }) {
        observedCapturedUsdMicros.push(ctx.usdMicros ?? 0);
        return { reasons: [] };
      },
      async releaseReservation() {
        return { reasons: [] };
      },
    } as never,
    quotaPolicy: {
      async evaluatePlanQuota() {
        return { allowed: true, reasons: [] };
      },
    },
    enqueueRun: async () => {},
  });

  // 1. Plan
  const { planRun } = await controller.createCapsulePlan(capsule.id, { actor: OWNER });
  const finishedPlan = await controller.runQueuedPlan(planRun.id);
  expect(finishedPlan?.status).toBe("succeeded");
  expect(finishedPlan?.runnerAssignment?.selfManaged).toBe(true);
  expect(finishedPlan?.runnerAssignment?.connectionBacked).toBe(true);
  expect(finishedPlan?.planDigest).toBe(mock.planDigest);

  // 2. Apply
  const { applyRun } = await controller.createApplyRun(
    {
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(finishedPlan!),
    },
    { actor: OWNER },
  );
  const { applyRun: finishedApply } = await controller.runQueuedApply(applyRun.id);
  expect(finishedApply.status).toBe("succeeded");
  const appliedState = await store.getStateVersion(finishedApply.stateVersionId!);
  expect(appliedState?.generation).toBe(1);
  expect(appliedState?.digest).toBe(mock.appliedStateDigest);

  // 3. Destroy Plan (requires approval) -> Destroy Apply
  const { planRun: destroyPlan } = await controller.createCapsuleDestroyPlan(capsule.id, {
    actor: OWNER,
  });
  const finishedDestroyPlan = await controller.runQueuedPlan(destroyPlan.id);
  expect(finishedDestroyPlan?.status).toBe("waiting_approval");
  await controller.approveRun(finishedDestroyPlan.id, { approvedBy: OWNER });
  const { applyRun: destroyApply } = await controller.createApplyRun(
    {
      planRunId: destroyPlan.id,
      expected: applyExpectedGuardFromPlanRun(finishedDestroyPlan!),
    },
    { actor: OWNER },
  );
  const { applyRun: finishedDestroy } = await controller.runQueuedApply(destroyApply.id);
  expect(finishedDestroy.status).toBe("succeeded");
  const destroyedState = await store.getStateVersion(finishedDestroy.stateVersionId!);
  expect(destroyedState?.generation).toBe(2);
  expect(destroyedState?.digest).toBe(mock.destroyedStateDigest);
  expect(finishedDestroy.outputId).toBeUndefined();

  // Official operator compute charges and metering observations must stay ZERO.
  expect(observedEstimatedUsdMicros.every((v) => v === 0)).toBe(true);
  expect(observedCapturedUsdMicros.every((v) => v === 0)).toBe(true);
  const observationRows = await db.prepare("select * from runner_request_observations").all().catch(() => ({ results: [] }));
  expect(observationRows.results).toEqual([]);

  // Every container instance (4 total: plan, apply, destroy_plan, destroy_apply) was retired cleanly.
  expect(mock.launchCount()).toBe(4);
  expect(mock.retiredIds).toEqual(["cfinst_1", "cfinst_2", "cfinst_3", "cfinst_4"]);
  expect(mock.instances.size).toBe(0);

  // Customer Cloudflare API token must NEVER appear in any relay header or request body.
  for (const call of mock.relayCalls) {
    expect(JSON.stringify(call.headers)).not.toContain(CUSTOMER_API_TOKEN);
    expect(call.headers.authorization).toMatch(/^Bearer cf_relay_ephemeral_token_/);
  }
  for (const body of mock.relayBodies) {
    expect(body).not.toContain(CUSTOMER_API_TOKEN);
  }

  // R2 stored artifacts and State MUST be encrypted ciphertext, decryptable to the exact bytes.
  const crypto = StateArtifactCrypto.fromEnv({ TAKOSUMI_SECRET_STORE_PASSPHRASE: PASSPHRASE });
  const encryptedStateKeys = [...r2State.objects.keys()].filter((k) => k.endsWith(".tfstate.enc"));
  expect(encryptedStateKeys.length).toBeGreaterThanOrEqual(2);
  for (const key of encryptedStateKeys) {
    const sealed = r2State.objects.get(key)!.bytes;
    const text = new TextDecoder().decode(sealed);
    expect(text).not.toContain("null_resource");
    expect(text).not.toContain(CUSTOMER_API_TOKEN);
  }
  const latestStateKey = encryptedStateKeys.sort().at(-1)!;
  expect(await crypto.open(r2State.objects.get(latestStateKey)!.bytes, mock.destroyedStateDigest)).toEqual(
    mock.destroyedStateBytes,
  );
  const encryptedPlanKeys = [...r2Artifacts.objects.keys()].filter((k) => k.endsWith("plan.bin.enc"));
  expect(encryptedPlanKeys).toHaveLength(2);
  expect(await crypto.open(r2Artifacts.objects.get(encryptedPlanKeys[0]!)!.bytes, mock.planDigest)).toEqual(
    mock.planBytes,
  );
});

test("Cloudflare customer source checks use only their run and reclaim uncertain read tasks", async () => {
  const connection = makeConnection();
  const target = { connectionId: connection.id, ownerAccountId: OWNER, workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID, imageDigest: IMAGE_DIGEST };
  const connectionRevision = await stableJsonDigest(connection);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision: connectionRevision })).slice(7);
  const policy = { standardExecutorId: EXECUTOR_ID, standardImageDigest: IMAGE_DIGEST,
    label: "Cloudflare Containers",
    verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: true, compatible: true }) };
  for (const phase of ["source_sync", "compatibility_check"] as const) {
    const runId = `read_${phase}`;
    const invocation = { ...target, capsuleId: "cap_1", planRunId: runId, runId,
      requestedBy: OWNER, phase, profileId, connectionRevision };
    const control = { runLease: { runId, leaseToken: "lease_read" },
      approvalExpiresAt: Date.now() + 60_000, checkClaim: async () => {} };
    const approval = { executionApproved: true, spendingApproved: true,
      approvalId: `appr_${phase}`, expiresAt: Date.now() + 60_000 };
    const makeDriver = (mock: ReturnType<typeof createMockCloudflareContainers>) =>
      createCloudflareContainerDriver({ accountId: ACCOUNT_ID, applicationId: APPLICATION_ID,
        profileId, imageDigest: IMAGE_DIGEST, relayOrigin: RELAY_ORIGIN, imagePolicy: policy,
        contextForRun: async () => ({ storage: new MemoryDoStorage() } as never),
        resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
        apiFetch: mock.apiFetch, relayFetch: mock.relayFetch });
    const mock = createMockCloudflareContainers();
    const driver = makeDriver(mock);
    await driver.withTask(invocation, control, approval, async (_receipt, transport) => {
      const root = `https://opentofu-runner.internal/runs/${runId}`;
      expect((await transport.fetch(new Request("https://opentofu-runner.internal/healthz"))).status).toBe(200);
      if (phase === "source_sync") {
        expect((await transport.fetch(new Request(root + "/artifacts/source-archive"))).status).toBe(404);
        await expect(transport.fetch(new Request(root + "/source-archive/restore",
          { method: "PUT", body: "archive" }))).rejects.toMatchObject({ code: "relay_unavailable" });
      } else {
        expect((await transport.fetch(new Request(root + "/source-archive/restore",
          { method: "PUT", body: "archive" }))).status).toBe(200);
        await expect(transport.fetch(new Request(root + "/artifacts/source-archive")))
          .rejects.toMatchObject({ code: "relay_unavailable" });
      }
      await expect(transport.fetch(new Request(root + "/artifacts/tfstate")))
        .rejects.toMatchObject({ code: "relay_unavailable" });
      await expect(transport.fetch(new Request(root.replace(runId, "other"),
        { method: "POST", body: "{}" }))).rejects.toMatchObject({ code: "relay_unavailable" });
      return "read-only";
    });
    expect(mock.instances.size).toBe(0);
    expect(mock.retiredIds).toHaveLength(1);
    const lost = createMockCloudflareContainers({ failSubmit: true });
    await expect(makeDriver(lost).withTask(invocation, control, approval, async (_receipt, transport) =>
      transport.fetch(new Request(`https://opentofu-runner.internal/runs/${runId}`,
        { method: "POST", body: "{}" })))).rejects.toMatchObject({ code: "relay_unavailable" });
    expect(lost.retiredIds).toHaveLength(1);
    expect(lost.instances.size).toBe(0);
    const badLease = createMockCloudflareContainers();
    await expect(makeDriver(badLease).withTask(invocation,
      { ...control, runLease: { runId: "other", leaseToken: "lease_read" } }, approval,
      async () => "never")).rejects.toMatchObject({ code: "invalid_configuration" });
    expect(badLease.instances.size).toBe(0);
    const revoked = createMockCloudflareContainers();
    await expect(makeDriver(revoked).withTask(invocation,
      { ...control, checkClaim: async () => { throw new Error("lease revoked"); } }, approval,
      async () => "never")).rejects.toThrow("lease revoked");
    expect(revoked.instances.size).toBe(0);
    const revokedAfterLaunch = createMockCloudflareContainers();
    let checks = 0;
    await expect(makeDriver(revokedAfterLaunch).withTask(invocation,
      { ...control, checkClaim: async () => {
        if (++checks > 1) throw new Error("lease revoked");
      } }, approval, async () => "never")).rejects.toThrow("lease revoked");
    expect(checks).toBeGreaterThan(1);
    expect(revokedAfterLaunch.instances.size).toBe(0);
  }
});

test("CloudflareContainerDriver fails closed on operator compute, untrusted image, lost launch reply, duplicate instance, abort cleanup, and secret sanitization", async () => {
  const connection = makeConnection();
  const target = {
    connectionId: connection.id,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
  };
  const connectionRevision = await stableJsonDigest(connection);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision: connectionRevision })).slice(7);
  const invocation = {
    ...target,
    capsuleId: "cap_1",
    planRunId: "plan_1",
    runId: "plan_1",
    requestedBy: OWNER,
    phase: "plan" as const,
    profileId,
    connectionRevision,
  };
  const control = {
    runLease: { runId: invocation.runId, leaseToken: "lease_tok_1" },
    approvalExpiresAt: Date.now() + 60_000,
    checkClaim: async () => {},
  };
  const approval = {
    executionApproved: true as const,
    spendingApproved: true as const,
    approvalId: "appr_1",
    expiresAt: Date.now() + 60_000,
  };
  const dummyContext = async () => ({ storage: new MemoryDoStorage() } as never);
  const okPolicy = {
    standardExecutorId: EXECUTOR_ID,
    standardImageDigest: IMAGE_DIGEST,
    label: "Cloudflare Containers",
    verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: true, compatible: true }),
  };

  // 1. Refuses operator and any non-customer compute invocations (strict allowlist).
  {
    const mock = createMockCloudflareContainers();
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(
      driver.withTask({ ...invocation, computeProvider: "operator" }, control, approval, async () => "x"),
    ).rejects.toThrow("refuses non-customer compute");
    await expect(
      driver.withTask(
        { ...invocation, computeProvider: "third-party" as unknown as "customer" },
        control,
        approval,
        async () => "x",
      ),
    ).rejects.toThrow("refuses non-customer compute");
    expect(mock.apiCalls).toEqual([]);
  }

  // 2. Refuses unreviewed / untrusted image before touching Cloudflare API.
  {
    const mock = createMockCloudflareContainers();
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: {
        ...okPolicy,
        verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: false, compatible: true }),
      },
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "failed review policy",
    );
    expect(mock.apiCalls).toEqual([]);
  }

  // 3. Tampered imageDigest returned by Cloudflare on launch is rejected AND force-retired.
  {
    const mock = createMockCloudflareContainers({ tamperImageDigest: "sha256:" + "9".repeat(64) });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "image digest mismatch",
    );
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // 4. Relay token equal to account API token is rejected AND force-retired.
  {
    const mock = createMockCloudflareContainers({ reuseAccountTokenAsRelay: true });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "distinct instance relay token",
    );
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // 5. Lost launch reply: re-queries by invocation identity, force-retires orphan, never double-launches, never leaks secret!
  {
    const mock = createMockCloudflareContainers({ loseLaunchReply: true });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    let caught: unknown;
    try {
      await driver.withTask(invocation, control, approval, async () => "x");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloudflareContainerDriverError);
    expect((caught as CloudflareContainerDriverError).code).toBe("launch_unconfirmed");
    expect((caught as Error).message).not.toContain(CUSTOMER_API_TOKEN);
    // Exactly 1 POST launch attempted, followed by inspect re-query and forced DELETE retirement.
    expect(mock.launchCount()).toBe(1);
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // 6. Existing instance on pre-launch inspect prevents duplicate launch (0 POST /instances).
  {
    const mock = createMockCloudflareContainers();
    const invDigest = await stableJsonDigest(invocation);
    mock.instances.set("cfinst_existing", {
      id: "cfinst_existing",
      name: "tks-cf-" + invDigest.slice(7, 39),
      status: "running",
      image_digest: IMAGE_DIGEST,
      relay_token: "cf_relay_existing_" + "y".repeat(24),
      metadata: {
        invocationDigest: invDigest,
        runId: invocation.runId,
        profileId,
      },
    });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "already exists",
    );
    expect(mock.launchCount()).toBe(0);
    // Explicit inspectInstance + retireInstance work cleanly for operator/reconciler cleanup.
    const inspected = await driver.inspectInstance({
      token: CUSTOMER_API_TOKEN,
      invocationDigest: invDigest,
      runId: invocation.runId,
    });
    expect(inspected?.instanceId).toBe("cfinst_existing");
    expect(
      await driver.retireInstance({
        token: CUSTOMER_API_TOKEN,
        instanceId: "cfinst_existing",
        invocationDigest: invDigest,
      }),
    ).toBe(true);
    expect(mock.instances.size).toBe(0);
  }

  // 7. Error or cancellation during Plan/pre-dispatch forces cleanup AND sanitizes secret-bearing relay errors.
  {
    const mock = createMockCloudflareContainers({ failRelayWithSecret: true });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    let caught: unknown;
    try {
      await driver.withTask(invocation, control, approval, async (_receipt, transport) => {
        await transport.fetch(
          new Request(`https://opentofu-runner.internal/runs/${invocation.runId}`, {
            method: "POST",
            body: "{}",
          }),
        );
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloudflareContainerDriverError);
    expect((caught as CloudflareContainerDriverError).code).toBe("relay_unavailable");
    expect((caught as Error).message).not.toContain(CUSTOMER_API_TOKEN);
    expect((caught as Error).message).not.toContain("cf_relay_ephemeral_token");
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // 8. Indeterminate Apply (lost reply after POST /runs/<id>) retains container for reconciliation.
  {
    const mock = createMockCloudflareContainers({ failSubmit: true });
    const applyInvocation = {
      ...invocation,
      runId: "apply_1",
      phase: "apply" as const,
    };
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(
      driver.withTask(
        applyInvocation,
        { ...control, runLease: { runId: "apply_1", leaseToken: "lease_apply_1" } },
        approval,
        async (_receipt, transport) => {
          await transport.fetch(new Request("https://opentofu-runner.internal/runs/plan_1/provider-lockfile/restore", {
            method: "PUT", headers: { "content-type": "application/vnd.opentofu.lock.hcl" }, body: "lock-file",
          }));
          await transport.fetch(
            new Request("https://opentofu-runner.internal/runs/apply_1", {
              method: "POST", headers: { "x-takosumi-provider-lock-restore-digest": `sha256:${"c".repeat(64)}` },
              body: "{}",
            }),
          );
        },
      ),
    ).rejects.toThrow("relay request failed");
    expect(mock.relayCalls.some(call => call.method === "PUT" &&
      call.path === "/runs/plan_1/provider-lockfile/restore" &&
      call.headers["x-takosumi-provider-lock-restore-digest"] === undefined)).toBe(true);
    expect(mock.relayCalls.some(call => call.method === "POST" && call.path === "/runs/apply_1" &&
      call.headers["x-takosumi-provider-lock-restore-digest"] === `sha256:${"c".repeat(64)}`)).toBe(true);
    // Must NOT delete prematurely on indeterminate apply; stays available for reconciliation.
    expect(mock.retiredIds).toEqual([]);
    expect(mock.instances.size).toBe(1);
    const invDigest = await stableJsonDigest(applyInvocation);
    const found = await driver.inspectInstance({
      token: CUSTOMER_API_TOKEN,
      invocationDigest: invDigest,
      runId: "apply_1",
    });
    expect(found?.instanceId).toBe("cfinst_1");
    expect(
      await driver.retireInstance({
        token: CUSTOMER_API_TOKEN,
        instanceId: found!.instanceId,
        invocationDigest: invDigest,
      }),
    ).toBe(true);
    expect(mock.instances.size).toBe(0);
  }

  // 9. Pre-dispatch cancellation on Apply (!submitted) force-retires the container immediately.
  {
    const mock = createMockCloudflareContainers();
    const abort = new AbortController();
    const applyInvocation = {
      ...invocation,
      runId: "apply_abort_1",
      phase: "apply" as const,
    };
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(
      driver.withTask(
        applyInvocation,
        {
          ...control,
          runLease: { runId: "apply_abort_1", leaseToken: "lease_abort_1" },
          signal: abort.signal,
        },
        approval,
        async (_receipt, transport) => {
          await transport.fetch(new Request("https://opentofu-runner.internal/healthz"));
          abort.abort(new Error("operator cancelled apply before dispatch"));
          abort.signal.throwIfAborted();
        },
      ),
    ).rejects.toThrow("operator cancelled apply");
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // 10. Cross-connection / cross-owner credential mismatch and secret-bearing resolveCredentials failure fail closed cleanly.
  {
    const mock = createMockCloudflareContainers();
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({
        connection: { ...connection, ownerAccountId: "tsub_other_owner" },
        token: CUSTOMER_API_TOKEN,
      }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "does not match invocation owner",
    );
    expect(mock.apiCalls).toEqual([]);

    const throwingDriver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => {
        throw new Error(`vault unwrap failed for ${CUSTOMER_API_TOKEN}`);
      },
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    let caught: unknown;
    try {
      await throwingDriver.withTask(invocation, control, approval, async () => "x");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloudflareContainerDriverError);
    expect((caught as Error).message).not.toContain(CUSTOMER_API_TOKEN);
    expect(mock.apiCalls).toEqual([]);
  }

  // 11. Disallowed relay paths (cross-run path, query string, or lease header) are refused fail-closed.
  {
    const mock = createMockCloudflareContainers();
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await driver.withTask(invocation, control, approval, async (_receipt, transport) => {
      await expect(
        transport.fetch(new Request("https://opentofu-runner.internal/runs/other_run_id", { method: "POST" })),
      ).rejects.toThrow("Disallowed Container relay request");
      await expect(
        transport.fetch(new Request(`https://opentofu-runner.internal/runs/${invocation.runId}?x=1`, { method: "POST" })),
      ).rejects.toThrow("Disallowed Container relay request");
      await expect(
        transport.fetch(
          new Request("https://opentofu-runner.internal/healthz", {
            headers: { "x-takosumi-run-lease": "forged-lease" },
          }),
        ),
      ).rejects.toThrow("Disallowed Container relay request");
    });
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }
});

test("cloudflareCustomerRunnerComposition integrates fail-closed with deployControlServiceOptions and D1 connection rotation", async () => {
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
  const connection = makeConnection();
  await store.putConnection(connection);

  const target = {
    connectionId: connection.id,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
  };
  const policy = {
    canRunInWorkspace: async (account: string, workspace: string) =>
      account === OWNER && workspace === WORKSPACE,
    imagePolicy: {
      standardExecutorId: EXECUTOR_ID,
      standardImageDigest: IMAGE_DIGEST,
      label: "Cloudflare Containers",
      verify: async (candidate: typeof target) => ({
        imageDigest: candidate.imageDigest,
        trusted: candidate.imageDigest === IMAGE_DIGEST,
        compatible: true,
      }),
    },
  };

  const approved = await proposeD1CustomerRunner(db, target, policy);
  const { executionEvidenceAuthority: _ignored, ...baseProfile } = createDefaultRunnerProfiles(1)[0]!;
  const mock = createMockCloudflareContainers();
  const registration = {
    approved,
    profile: { ...baseProfile, name: "Customer Cloudflare Containers", substrate: "oci-remote" },
    cloudflare: {
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      relayOrigin: RELAY_ORIGIN,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    },
    ...policy,
    authorize: async () => ({
      executionApproved: true as const,
      spendingApproved: true as const,
      approvalId: "cf-comp-appr-1",
      expiresAt: Date.now() + 60_000,
    }),
  };

  const env = {
    TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: authority.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: authority.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: "sha256:" + "f".repeat(64),
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + approved.profileId,
  } as unknown as CloudflareWorkerEnv;

  // Missing release pins and duplicate registrations fail closed.
  expect(() => cloudflareCustomerRunnerComposition({} as CloudflareWorkerEnv, [registration])).toThrow(
    "release pins",
  );
  expect(() => cloudflareCustomerRunnerComposition(env, [registration, registration])).toThrow(
    "Invalid customer Cloudflare Container registration",
  );

  // API-only composition (no storage) and RunOwner composition produce identical profile catalogs.
  const apiOptions = deployControlServiceOptions({
    ...env,
    TAKOSUMI_RUNNER_HOST_COMPOSITION: cloudflareCustomerRunnerComposition(env, [registration]),
  });
  const ownerStorage = new MemoryDoStorage();
  const ownerOptions = deployControlServiceOptions({
    ...env,
    TAKOSUMI_RUNNER_HOST_COMPOSITION: cloudflareCustomerRunnerComposition(
      env,
      [registration],
      ownerStorage as never,
    ),
  });
  expect(apiOptions.runnerProfiles[1]).toEqual(ownerOptions.runnerProfiles[1]);
  expect(apiOptions.runnerProfiles[1]?.executionEvidenceAuthority).toEqual(authority);

  // Active qualified connection resolves cleanly with computeProvider="customer".
  const activeRunners = await resolveD1RunnerExecutors(db, apiOptions);
  const resolved = activeRunners.get(EXECUTOR_ID);
  expect(resolved?.computeProvider).toBe("customer");
  expect(await resolved!.connectionTarget!(apiOptions.runnerProfiles[1]!, WORKSPACE)).toBe(
    connection.displayName,
  );

  // Connection rotation immediately withdraws the old pinned profile.
  await store.putConnection({ ...connection, updatedAt: "2026-12-22T01:00:00.000Z" });
  expect((await resolveD1RunnerExecutors(db, ownerOptions)).size).toBe(0);

  // A deployment-only connection (lacking runner.oci.launch) is refused by launchVerifier fail-closed.
  const deployOnlyConnection = makeConnection({
    capabilities: [CLOUDFLARE_ACCOUNT_WORKERS_SUBDOMAIN_CAPABILITY],
  });
  await store.putConnection(deployOnlyConnection);
  const deployOnlyApproved = await proposeD1CustomerRunner(db, target, policy);
  const deployOnlyEnv = {
    ...env,
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + deployOnlyApproved.profileId,
  } as unknown as CloudflareWorkerEnv;
  const deployOnlyOptions = deployControlServiceOptions({
    ...deployOnlyEnv,
    TAKOSUMI_RUNNER_HOST_COMPOSITION: cloudflareCustomerRunnerComposition(deployOnlyEnv, [
      { ...registration, approved: deployOnlyApproved },
    ]),
  });
  const deployOnlyRunners = await resolveD1RunnerExecutors(db, deployOnlyOptions);
  const deployOnlyResolved = deployOnlyRunners.get(EXECUTOR_ID);
  expect(deployOnlyResolved).toBeDefined();
  await expect(
    deployOnlyResolved!.connectionTarget!(deployOnlyOptions.runnerProfiles[1]!, WORKSPACE),
  ).rejects.toThrow("unavailable");
});

test("regression: SSRF relay hosts, arbitrary Cloudflare API bases, stalled stream aborts, tampered orphan recovery, pre-submit expiry, HTTP 408, and retirement warnings", async () => {
  const connection = makeConnection();
  const target = {
    connectionId: connection.id,
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
  };
  const connectionRevision = await stableJsonDigest(connection);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision: connectionRevision })).slice(7);
  const invocation = {
    ...target,
    capsuleId: "cap_reg_1",
    planRunId: "plan_reg_1",
    runId: "plan_reg_1",
    requestedBy: OWNER,
    phase: "plan" as const,
    profileId,
    connectionRevision,
  };
  const control = {
    runLease: { runId: invocation.runId, leaseToken: "lease_reg_1" },
    approvalExpiresAt: Date.now() + 60_000,
    checkClaim: async () => {},
  };
  const approval = {
    executionApproved: true as const,
    spendingApproved: true as const,
    approvalId: "appr_reg_1",
    expiresAt: Date.now() + 60_000,
  };
  const dummyContext = async () => ({ storage: new MemoryDoStorage() } as never);
  const okPolicy = {
    standardExecutorId: EXECUTOR_ID,
    standardImageDigest: IMAGE_DIGEST,
    label: "Cloudflare Containers",
    verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: true, compatible: true }),
  };

  // [High 2a] SSRF / internal / metadata / single-label / api.cloudflare.com relay origins are rejected.
  const blockedRelayOrigins = [
    "https://localhost",
    "https://runner.localhost",
    "https://runner.local",
    "https://opentofu-runner.internal",
    "https://box.home.arpa",
    "https://intranet",
    "https://api.cloudflare.com",
    "https://sub.api.cloudflare.com",
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://10.0.0.5",
    "https://172.16.0.1",
    "https://192.168.1.10",
    "https://[::1]",
    "https://[fc00::1]",
    "https://[fe80::1]",
  ];
  for (const badOrigin of blockedRelayOrigins) {
    expect(() =>
      createCloudflareContainerDriver({
        accountId: ACCOUNT_ID,
        applicationId: APPLICATION_ID,
        profileId,
        imageDigest: IMAGE_DIGEST,
        relayOrigin: badOrigin,
        imagePolicy: okPolicy,
        contextForRun: dummyContext,
        resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      }),
    ).toThrow(CloudflareContainerDriverError);
  }

  // [High 2b] normalizeCloudflareApiBase strictly pins https://api.cloudflare.com/client/v4.
  expect(normalizeCloudflareApiBase()).toBe("https://api.cloudflare.com/client/v4");
  expect(normalizeCloudflareApiBase("https://api.cloudflare.com/client/v4/")).toBe(
    "https://api.cloudflare.com/client/v4",
  );
  for (const badBase of [
    "https://evil.example/client/v4",
    "https://api.cloudflare.com.evil.example/client/v4",
    "https://api.cloudflare.com/other",
    "http://api.cloudflare.com/client/v4",
    "https://127.0.0.1/client/v4",
    "https://api.cloudflare.com/client/v4?x=1",
  ]) {
    expect(() => normalizeCloudflareApiBase(badBase)).toThrow();
    let probeCalls = 0;
    const probeRes = await verifyCloudflareContainerLaunchToken({
      token: CUSTOMER_API_TOKEN,
      accountId: ACCOUNT_ID,
      apiBaseUrl: badBase,
      fetch: async () => {
        probeCalls++;
        return new Response();
      },
    });
    expect(probeRes).toEqual({ ok: false, reason: "probe_unavailable" });
    expect(probeCalls).toBe(0);
    expect(() =>
      createCloudflareContainerDriver({
        accountId: ACCOUNT_ID,
        applicationId: APPLICATION_ID,
        profileId,
        imageDigest: IMAGE_DIGEST,
        relayOrigin: RELAY_ORIGIN,
        apiBaseUrl: badBase,
        imagePolicy: okPolicy,
        contextForRun: dummyContext,
        resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      }),
    ).toThrow("Invalid Cloudflare API base URL");
  }

  // [Medium 4] Stalled JSON response stream aborts promptly when AbortSignal fires.
  {
    const abort = new AbortController();
    let streamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"success":true,"result":'));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const pending = verifyCloudflareContainerLaunchToken({
      token: CUSTOMER_API_TOKEN,
      accountId: ACCOUNT_ID,
      signal: abort.signal,
      fetch: async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    setTimeout(() => abort.abort(new Error("probe cancelled")), 15);
    const result = await pending;
    expect(result).toEqual({ ok: false, reason: "probe_unavailable" });
    expect(streamCancelled).toBe(true);
  }

  // [High 1a] Pre-launch inspect detects existing tampered/mismatched instance and refuses launch (0 POSTs).
  {
    const mock = createMockCloudflareContainers();
    const invDigest = await stableJsonDigest(invocation);
    mock.instances.set("cfinst_tampered_existing", {
      id: "cfinst_tampered_existing",
      name: "tks-cf-" + invDigest.slice(7, 39),
      status: "running",
      image_digest: "sha256:" + "8".repeat(64),
      relay_token: "cf_relay_tampered_" + "z".repeat(24),
      metadata: {},
    });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(
      driver.inspectInstance({
        token: CUSTOMER_API_TOKEN,
        invocationDigest: invDigest,
        runId: invocation.runId,
      }),
    ).rejects.toThrow("image digest mismatch");
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "Mismatched customer Cloudflare Container instance already exists",
    );
    expect(mock.launchCount()).toBe(0);
  }

  // [High 1b] POST /instances 201 omits result.id AND tampers metadata -> re-query finds & retires orphan!
  {
    const mock = createMockCloudflareContainers({
      omitCreateId: true,
      tamperMetadata: { invocationDigest: "wrong" },
    });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "image digest mismatch",
    );
    expect(mock.launchCount()).toBe(1);
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // [High 1c] Lost launch reply with tampered image_digest + missing metadata -> re-query still retires orphan!
  {
    const mock = createMockCloudflareContainers({
      loseLaunchReply: true,
      tamperImageDigest: "sha256:" + "7".repeat(64),
      tamperMetadata: {},
    });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    await expect(driver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
      "launch response was lost",
    );
    expect(mock.launchCount()).toBe(1);
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // [High 3] Apply deadline expiry right before POST /runs/<id> keeps submitted=false and force-retires!
  {
    const mock = createMockCloudflareContainers();
    let clock = 1_766_000_000_000;
    const applyInvocation = {
      ...invocation,
      runId: "apply_exp_1",
      phase: "apply" as const,
    };
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
      now: () => clock,
    });
    let caught: unknown;
    try {
      await driver.withTask(
        applyInvocation,
        {
          ...control,
          runLease: { runId: "apply_exp_1", leaseToken: "lease_exp_1" },
          approvalExpiresAt: clock + 5_000,
        },
        { ...approval, expiresAt: clock + 5_000 },
        async (_receipt, transport) => {
          await transport.fetch(new Request("https://opentofu-runner.internal/healthz"));
          clock += 10_000; // Lease expires BEFORE mutating POST leaves host!
          await transport.fetch(
            new Request("https://opentofu-runner.internal/runs/apply_exp_1", {
              method: "POST",
              body: "{}",
            }),
          );
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloudflareContainerDriverError);
    expect((caught as CloudflareContainerDriverError).code).toBe("deadline_exceeded");
    expect(mock.relayCalls.filter((c) => c.method === "POST")).toEqual([]);
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // [Low 6a] HTTP 408 on POST /instances is treated as launch_unconfirmed -> re-queried and retired.
  {
    const mock = createMockCloudflareContainers({ createStatus: 408 });
    const driver = createCloudflareContainerDriver({
      accountId: ACCOUNT_ID,
      applicationId: APPLICATION_ID,
      profileId,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: okPolicy,
      contextForRun: dummyContext,
      resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
      apiFetch: mock.apiFetch,
      relayFetch: mock.relayFetch,
    });
    let caught: unknown;
    try {
      await driver.withTask(invocation, control, approval, async () => "x");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloudflareContainerDriverError);
    expect((caught as CloudflareContainerDriverError).code).toBe("launch_unconfirmed");
    expect(mock.launchCount()).toBe(1);
    expect(mock.retiredIds).toEqual(["cfinst_1"]);
    expect(mock.instances.size).toBe(0);
  }

  // [Low 6b] Retirement failure on tampered imageDigest or relay-token reuse logs a sanitized warning.
  {
    const warnings: Array<{ message: unknown; meta: unknown }> = [];
    const origWarn = console.warn;
    console.warn = (message?: unknown, meta?: unknown) => {
      warnings.push({ message, meta });
    };
    try {
      const mockTamper = createMockCloudflareContainers({
        tamperImageDigest: "sha256:" + "6".repeat(64),
        failDelete: true,
      });
      const tamperDriver = createCloudflareContainerDriver({
        accountId: ACCOUNT_ID,
        applicationId: APPLICATION_ID,
        profileId,
        imageDigest: IMAGE_DIGEST,
        relayOrigin: RELAY_ORIGIN,
        imagePolicy: okPolicy,
        contextForRun: dummyContext,
        resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
        apiFetch: mockTamper.apiFetch,
        relayFetch: mockTamper.relayFetch,
      });
      await expect(tamperDriver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
        "image digest mismatch",
      );

      const mockReuse = createMockCloudflareContainers({
        reuseAccountTokenAsRelay: true,
        failDelete: true,
      });
      const reuseDriver = createCloudflareContainerDriver({
        accountId: ACCOUNT_ID,
        applicationId: APPLICATION_ID,
        profileId,
        imageDigest: IMAGE_DIGEST,
        relayOrigin: RELAY_ORIGIN,
        imagePolicy: okPolicy,
        contextForRun: dummyContext,
        resolveCredentials: async () => ({ connection, token: CUSTOMER_API_TOKEN }),
        apiFetch: mockReuse.apiFetch,
        relayFetch: mockReuse.relayFetch,
      });
      await expect(reuseDriver.withTask(invocation, control, approval, async () => "x")).rejects.toThrow(
        "distinct instance relay token",
      );
    } finally {
      console.warn = origWarn;
    }
    expect(warnings).toEqual([
      { message: "Customer Cloudflare Container retirement pending", meta: { runId: invocation.runId } },
      { message: "Customer Cloudflare Container retirement pending", meta: { runId: invocation.runId } },
    ]);
  }
});
