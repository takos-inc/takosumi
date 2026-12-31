import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract/connections";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import {
  createDefaultRunnerProfiles,
  OpenTofuController,
} from "../../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import {
  discoverTakoformContainerHost,
  normalizeTakoformHostOrigin,
  qualifyTakoformContainerConnection,
  TAKOFORM_CONTAINER_FORM_URL,
  TAKOFORM_CONTAINER_LAUNCH_CAPABILITY,
  TAKOFORM_CONTAINER_V2_CAPABILITY,
  validatePinnedOciImageRef,
  validateTakoformContainerConnection,
  validateTakoformRegistryAuthJson,
  verifyTakoformContainerLaunchToken,
} from "../../../providers/takoform/container-launch.ts";
import type { CloudflareWorkerEnv, R2Bucket } from "../../../worker/src/bindings.ts";
import {
  ownerRunnerComposition,
  takoformCustomerRunnerComposition,
} from "../../../worker/src/customer_runner_registration.ts";
import {
  d1ConnectionRunnerComposition,
  proposeD1CustomerRunner,
  resolveD1RunnerExecutors,
  type D1LaunchControl,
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
import { runOwnerReceiptContext } from "../../../worker/src/run_owner_receipts.ts";
import { StateArtifactCrypto } from "../../../worker/src/state_crypto.ts";
import {
  createTakoformContainerDriver,
  TakoformContainerDriverError,
  takoformCustomerContainerLauncher,
  type TakoformCustomerCredentials,
} from "../../../worker/src/takoform_container_driver.ts";
import {
  fakeProviderVault,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority,
  seedCapsuleModel,
} from "../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";

const OWNER = "tsub_tf_customer_1";
const WORKSPACE = "ws_tf_customer_1";
const HOST_ORIGIN = "https://host.takoform-customer.example";
const OTHER_HOST_ORIGIN = "https://other.takoform-customer.example";
const RELAY_ORIGIN = "https://runner-relay.takoform-customer.example";
const EXECUTOR_ID = "takoform.customer_containers";
const IMAGE_DIGEST = authority.executorArtifact.digest;
const IMAGE_REF = `ghcr.io/takos-inc/takosumi-runner-readonly-mirror@${IMAGE_DIGEST}`;
const HOST_API_TOKEN = "tf_secret_host_bearer_token_never_expose_0123456789";
const RELAY_BEARER_TOKEN = "tf_distinct_relay_token_never_host_token_9876543210";
const PASSPHRASE = "takoform-container-test-passphrase-0123456789";
const TIME = "2026-12-22T00:00:00.000Z";

function sha256(bytes: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function makeTakoformConnection(options?: {
  readonly hostOrigin?: string;
  readonly providerSource?: string;
  readonly capabilities?: readonly string[];
  readonly status?: ProviderConnection["status"];
  readonly kind?: ProviderConnection["kind"];
  readonly expiresAt?: string;
}): ProviderConnection {
  const endpoint = options?.hostOrigin ?? HOST_ORIGIN;
  return {
    id: "conn_tf_containers_1",
    ownerAccountId: OWNER,
    scope: "personal",
    provider: "takos-inc/edge",
    providerSource: options?.providerSource ?? "registry.opentofu.org/takos-inc/edge",
    displayName: "Customer Takoform Edge v2 Host",
    status: options?.status ?? "verified",
    ...(options?.kind ? { kind: options.kind } : {}),
    materialization: "secret",
    envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"],
    createdAt: TIME,
    updatedAt: TIME,
    verifiedAt: TIME,
    ...(options?.expiresAt ? { expiresAt: options.expiresAt } : {}),
    credentialRecipe: { id: "takoform-v1", version: 1, authMode: "token" },
    scopeHints: {
      providerConfig: { endpoint },
    },
    credentialVerification: {
      kind: "takosumi.credential-verification@v1",
      verifierId: "takoform/container-v2@v1",
      capabilities: options?.capabilities ?? [
        TAKOFORM_CONTAINER_LAUNCH_CAPABILITY,
        TAKOFORM_CONTAINER_V2_CAPABILITY,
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

  async delete(key: string | readonly string[]) {
    for (const item of Array.isArray(key) ? key : [key]) this.objects.delete(item);
  }

  async list() {
    return { objects: [], truncated: false, delimitedPrefixes: [] };
  }
}

class FakeDoStorage {
  readonly data = new Map<string, unknown>();
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string | readonly string[]): Promise<boolean> {
    if (Array.isArray(key)) {
      let deleted = false;
      for (const item of key) deleted = this.data.delete(item) || deleted;
      return deleted;
    }
    return this.data.delete(key as string);
  }
  async list<T = unknown>(options?: { readonly prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const [k, v] of this.data.entries()) {
      if (!options?.prefix || k.startsWith(options.prefix)) out.set(k, v as T);
    }
    return out;
  }
  async getAlarm(): Promise<number | null> {
    return null;
  }
  async setAlarm(): Promise<void> {}
  async deleteAlarm(): Promise<void> {}
  async sync(): Promise<void> {}
  async transaction<T>(callback: (tx: FakeDoStorage) => Promise<T>): Promise<T> {
    return callback(this);
  }
}

interface MockTakoformResource {
  uid: string;
  form: string;
  name: string;
  clientReference: string;
  generation: number;
  phase: "pending" | "idle" | "deleting" | "error";
  spec: Record<string, unknown>;
  observed: Record<string, unknown>;
  output: Record<string, unknown>;
}

interface MockTakoformHostOptions {
  readonly basePath?: string;
  readonly advertiseContainerForm?: boolean;
  readonly tokenValid?: boolean;
  readonly asyncCreate?: boolean;
  readonly asyncCreatePollsBeforeReady?: number;
  readonly asyncCreateFails?: boolean;
  readonly failCreateAfterPersistStatus?: number;
  readonly throwCreateAfterPersist?: boolean;
  readonly bumpGenerationBeforeFirstDelete?: boolean;
  readonly asyncDelete?: boolean;
  readonly tamperExposurePublic?: boolean;
  readonly tamperOutputUrl?: string;
  readonly tamperImageDigest?: string;
}

function createMockTakoformV2Host(options: MockTakoformHostOptions = {}) {
  const basePath = options.basePath ?? "/v1";
  const baseUrl = `${HOST_ORIGIN}${basePath}`;
  const resources = new Map<string, MockTakoformResource>();
  const operations = new Map<
    string,
    {
      readonly id: string;
      readonly resourceUid: string;
      readonly action: "create" | "delete";
      remainingPendingPolls: number;
      readonly finalStatus: "succeeded" | "failed";
    }
  >();
  const createPayloads: Array<Record<string, unknown>> = [];
  const deleteCalls: Array<{ uid: string; generation: string | null; idempotencyKey: string | null }> = [];
  let seq = 0;
  let bumpedOnce = false;

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });

  const hostFetch = async (input: Request | string, init?: RequestInit): Promise<Response> => {
    const req = typeof input === "string" ? new Request(input, init) : input;
    const url = new URL(req.url);
    if (url.origin !== HOST_ORIGIN) {
      throw new Error(`Unexpected host origin: ${url.origin}`);
    }
    if (req.method === "GET" && url.pathname === "/.well-known/takoform") {
      return json({
        api: "takoform.com/v1",
        baseUrl,
        publicForms: false,
        privateInputs: true,
      });
    }
    const auth = req.headers.get("authorization");
    if (options.tokenValid === false || auth !== `Bearer ${HOST_API_TOKEN}`) {
      return json({ code: "unauthenticated" }, 401);
    }
    if (req.method === "GET" && url.pathname === `${basePath}/me`) {
      return json({ principal: "org_customer_1", label: "Customer Org" });
    }
    if (req.method === "GET" && url.pathname === `${basePath}/forms`) {
      const items =
        options.advertiseContainerForm === false
          ? [{ form: "https://edge.forms.takoform.com/forms/Worker/2.0.0/", update: true, privateInputs: true, interfaces: [] }]
          : [{ form: TAKOFORM_CONTAINER_FORM_URL, update: true, privateInputs: true, interfaces: ["https://edge.forms.takoform.com/interfaces/http-service/2.0.0"] }];
      const filterForm = url.searchParams.get("form");
      return json({
        items: filterForm ? items.filter((item) => item.form === filterForm) : items,
        nextCursor: null,
      });
    }
    if (req.method === "GET" && url.pathname === `${basePath}/resources`) {
      const clientReference = url.searchParams.get("clientReference");
      const form = url.searchParams.get("form");
      const items = [...resources.values()].filter(
        (item) =>
          (!clientReference || item.clientReference === clientReference) &&
          (!form || item.form === form),
      );
      return json({ items, nextCursor: null });
    }
    if (req.method === "POST" && url.pathname === `${basePath}/resources`) {
      const idempKey = req.headers.get("idempotency-key") ?? "";
      expect(idempKey).toMatch(/^[A-Za-z0-9._:-]{16,128}$/u);
      const body = (await req.json()) as Record<string, unknown>;
      createPayloads.push(body);
      const spec = body.spec as Record<string, unknown>;
      seq++;
      const uid = `res_cnt_${seq}`;
      const containerId = `cnt_${seq}`;
      const record: MockTakoformResource = {
        uid,
        form: String(body.form),
        name: String(body.name),
        clientReference: String(body.clientReference),
        generation: 1,
        phase: "idle",
        spec: {
          ...spec,
          ...(options.tamperExposurePublic ? { exposure: "public" } : {}),
        },
        observed: {
          exists: true,
          ready: true,
          exposure: options.tamperExposurePublic ? "public" : "private",
          activeImageDigest: options.tamperImageDigest ?? IMAGE_DIGEST,
        },
        output: {
          containerId,
          ...(options.tamperOutputUrl ? { url: options.tamperOutputUrl } : {}),
        },
      };
      resources.set(uid, record);
      if (options.throwCreateAfterPersist) {
        throw new Error("simulated network reset after persist");
      }
      if (options.failCreateAfterPersistStatus) {
        return json({ code: "temporarily-unavailable" }, options.failCreateAfterPersistStatus);
      }
      if (options.asyncCreate) {
        const opId = `op_create_${seq}`;
        operations.set(opId, {
          id: opId,
          resourceUid: uid,
          action: "create",
          remainingPendingPolls: options.asyncCreatePollsBeforeReady ?? 1,
          finalStatus: options.asyncCreateFails ? "failed" : "succeeded",
        });
        return json(
          {
            id: opId,
            resourceUid: uid,
            action: "create",
            generation: 1,
            status: "pending",
            reconciling: false,
            effect: "none",
          },
          202,
        );
      }
      return json(record, 201);
    }
    const opMatch = new RegExp(`^${basePath}/operations/([^/]+)$`).exec(url.pathname);
    if (req.method === "GET" && opMatch) {
      const op = operations.get(decodeURIComponent(opMatch[1]!));
      if (!op) return json({ code: "not-found" }, 404);
      if (op.remainingPendingPolls > 0) {
        op.remainingPendingPolls--;
        return json({
          id: op.id,
          resourceUid: op.resourceUid,
          action: op.action,
          generation: 1,
          status: "pending",
          reconciling: false,
          effect: "none",
        });
      }
      if (op.action === "delete" && op.finalStatus === "succeeded") {
        resources.delete(op.resourceUid);
      }
      return json({
        id: op.id,
        resourceUid: op.resourceUid,
        action: op.action,
        generation: 1,
        status: op.finalStatus,
        reconciling: false,
        effect: op.finalStatus === "succeeded" ? "complete" : "none",
      });
    }
    const resMatch = new RegExp(`^${basePath}/resources/([^/]+)$`).exec(url.pathname);
    if (resMatch) {
      const uid = decodeURIComponent(resMatch[1]!);
      const record = resources.get(uid);
      if (req.method === "GET") {
        if (!record) return json({ code: "not-found" }, 404);
        return json(record);
      }
      if (req.method === "DELETE") {
        const expectedGen = req.headers.get("expected-generation");
        const idempKey = req.headers.get("idempotency-key");
        deleteCalls.push({ uid, generation: expectedGen, idempotencyKey: idempKey });
        expect(idempKey ?? "").toMatch(/^[A-Za-z0-9._:-]{16,128}$/u);
        if (!record) return json({ code: "not-found" }, 404);
        if (options.bumpGenerationBeforeFirstDelete && !bumpedOnce) {
          bumpedOnce = true;
          record.generation += 1;
          return json({ code: "generation-mismatch" }, 409);
        }
        if (expectedGen !== String(record.generation)) {
          return json({ code: "generation-mismatch" }, 409);
        }
        if (options.asyncDelete) {
          seq++;
          const opId = `op_delete_${seq}`;
          operations.set(opId, {
            id: opId,
            resourceUid: uid,
            action: "delete",
            remainingPendingPolls: 0,
            finalStatus: "succeeded",
          });
          return json(
            {
              id: opId,
              resourceUid: uid,
              action: "delete",
              generation: record.generation,
              status: "pending",
              reconciling: false,
              effect: "none",
            },
            202,
          );
        }
        resources.delete(uid);
        return new Response(null, { status: 204 });
      }
    }
    return json({ code: "not-found" }, 404);
  };

  return { hostFetch, resources, createPayloads, deleteCalls, baseUrl };
}

function makeInvocation(profileId: string, overrides?: Partial<{
  computeProvider: "customer" | "operator";
  phase: "plan" | "apply" | "destroy" | "source_sync" | "compatibility_check";
  runId: string;
  planRunId: string;
}>) {
  const phase = overrides?.phase ?? "plan";
  const runId = overrides?.runId ?? "run_tf_1";
  const planRunId = overrides?.planRunId ??
    (["plan", "source_sync", "compatibility_check"].includes(phase) ? runId : "run_tf_plan_1");
  return {
    ...(overrides?.computeProvider ? { computeProvider: overrides.computeProvider } : {}),
    connectionId: "conn_tf_containers_1",
    ownerAccountId: OWNER,
    workspaceId: WORKSPACE,
    executorId: EXECUTOR_ID,
    imageDigest: IMAGE_DIGEST,
    capsuleId: "cap_tf_1",
    planRunId,
    requestedBy: OWNER,
    runId,
    phase,
    profileId,
    connectionRevision: "sha256:" + "a".repeat(64),
  };
}

function makeControl(runId: string, nowMs: number): D1LaunchControl {
  return {
    runLease: { runId, leaseToken: "lease_secret_token_never_relay", acquiredAt: nowMs - 1_000 },
    approvalExpiresAt: nowMs + 120_000,
    deadlineAt: nowMs + 120_000,
    checkClaim: async () => {},
  };
}

function makeApproval(nowMs: number) {
  return {
    executionApproved: true as const,
    spendingApproved: true as const,
    approvalId: "appr_tf_1",
    expiresAt: nowMs + 120_000,
  };
}

function makeImagePolicy() {
  return {
    standardExecutorId: EXECUTOR_ID,
    standardImageDigest: IMAGE_DIGEST,
    label: "Takoform Edge v2 Runner",
    verify: async () => ({ imageDigest: IMAGE_DIGEST, trusted: true, compatible: true }),
  };
}

test("Takoform origin, OCI digest pin, and registryAuthJson validation fail closed on SSRF and unpinned refs", () => {
  expect(normalizeTakoformHostOrigin(HOST_ORIGIN)).toBe(HOST_ORIGIN);
  expect(normalizeTakoformHostOrigin(`${HOST_ORIGIN}/`)).toBe(HOST_ORIGIN);
  for (const badOrigin of [
    "",
    "http://host.takoform.example",
    "https://user:pass@host.takoform.example",
    `${HOST_ORIGIN}/v1`,
    `${HOST_ORIGIN}?a=1`,
    "https://localhost",
    "https://127.0.0.1",
    "https://10.0.0.5",
    "https://169.254.169.254",
    "https://100.64.0.1",
    "https://[::1]",
    "https://runner.internal",
    "https://runner.home.arpa",
    "https://intranet",
    "https://staging-host.example.workers.dev",
  ]) {
    expect(() => normalizeTakoformHostOrigin(badOrigin)).toThrow();
  }
  expect(
    normalizeTakoformHostOrigin("https://staging-host.example.workers.dev", { allowWorkersDev: true }),
  ).toBe("https://staging-host.example.workers.dev");

  expect(validatePinnedOciImageRef(IMAGE_REF, IMAGE_DIGEST)).toEqual({
    imageRef: IMAGE_REF,
    digest: IMAGE_DIGEST,
  });
  for (const badImage of [
    "ghcr.io/takos-inc/runner:latest",
    "takosumi-runner@" + IMAGE_DIGEST,
    "localhost:5000/runner@" + IMAGE_DIGEST,
    "127.0.0.1:5000/runner@" + IMAGE_DIGEST,
    "ghcr.io/takos-inc/runner@sha256:nothex",
    "ghcr.io/takos-inc/runner:v1@" + IMAGE_DIGEST,
    `ghcr.io/takos-inc/runner@sha256:${"0".repeat(64)}`,
  ]) {
    expect(() => validatePinnedOciImageRef(badImage, IMAGE_DIGEST)).toThrow();
  }

  expect(validateTakoformRegistryAuthJson(JSON.stringify({ username: "u", password: "p" }))).toBe(true);
  expect(validateTakoformRegistryAuthJson(JSON.stringify({ bearer: "tok" }))).toBe(true);
  for (const badAuth of [
    "",
    "not-json",
    "{}",
    JSON.stringify({ username: "u" }),
    JSON.stringify({ username: "u", password: "p", extra: "x" }),
    JSON.stringify({ bearer: "" }),
    JSON.stringify({ bearer: "tok", extra: 1 }),
  ]) {
    expect(validateTakoformRegistryAuthJson(badAuth)).toBe(false);
  }
});

test("static and live Takoform Container/2.0.0 qualification rejects deployment-only tokens and unsupported Hosts", async () => {
  const validConn = makeTakoformConnection();
  expect(validateTakoformContainerConnection(validConn, HOST_ORIGIN)).toEqual({
    ok: true,
    hostOrigin: HOST_ORIGIN,
  });
  expect(
    validateTakoformContainerConnection(makeTakoformConnection({ capabilities: ["takoform.deploy.v1"] }), HOST_ORIGIN),
  ).toEqual({ ok: false, reason: "deployment_only_connection" });
  expect(
    validateTakoformContainerConnection(makeTakoformConnection({ kind: "operator" }), HOST_ORIGIN),
  ).toEqual({ ok: false, reason: "connection_invalid" });
  expect(
    validateTakoformContainerConnection(makeTakoformConnection({ hostOrigin: OTHER_HOST_ORIGIN }), HOST_ORIGIN),
  ).toEqual({ ok: false, reason: "host_mismatch" });

  const healthyHost = createMockTakoformV2Host();
  const discovered = await discoverTakoformContainerHost({
    hostOrigin: HOST_ORIGIN,
    fetch: healthyHost.hostFetch,
  });
  expect(discovered).toEqual({
    ok: true,
    hostOrigin: HOST_ORIGIN,
    baseUrl: `${HOST_ORIGIN}/v1`,
    publicForms: false,
    privateInputs: true,
  });
  expect(
    await qualifyTakoformContainerConnection({
      connection: validConn,
      token: HOST_API_TOKEN,
      expectedHostOrigin: HOST_ORIGIN,
      fetch: healthyHost.hostFetch,
    }),
  ).toEqual({
    ok: true,
    hostOrigin: HOST_ORIGIN,
    baseUrl: `${HOST_ORIGIN}/v1`,
    principal: "org_customer_1",
    capabilities: [TAKOFORM_CONTAINER_LAUNCH_CAPABILITY, TAKOFORM_CONTAINER_V2_CAPABILITY],
  });

  const noContainerHost = createMockTakoformV2Host({ advertiseContainerForm: false });
  expect(
    await verifyTakoformContainerLaunchToken({
      token: HOST_API_TOKEN,
      hostOrigin: HOST_ORIGIN,
      fetch: noContainerHost.hostFetch,
    }),
  ).toEqual({ ok: false, reason: "container_form_unsupported" });

  const badTokenHost = createMockTakoformV2Host({ tokenValid: false });
  expect(
    await verifyTakoformContainerLaunchToken({
      token: HOST_API_TOKEN,
      hostOrigin: HOST_ORIGIN,
      fetch: badTokenHost.hostFetch,
    }),
  ).toEqual({ ok: false, reason: "token_inactive" });
});

test("customer Container host relays only exact source and compatibility read routes", async () => {
  for (const phase of ["source_sync", "compatibility_check"] as const) {
    const nowMs = Date.now();
    const profileId = "oci-" + "b".repeat(64);
    const host = createMockTakoformV2Host();
    const relayed: string[] = [];
    const driver = createTakoformContainerDriver({
      hostOrigin: HOST_ORIGIN, profileId, imageRef: IMAGE_REF,
      imageDigest: IMAGE_DIGEST, relayOrigin: RELAY_ORIGIN,
      imagePolicy: makeImagePolicy(),
      contextForRun: async () => ({ storage: new FakeDoStorage() }),
      resolveCredentials: async () => ({ connection: makeTakoformConnection(),
        token: HOST_API_TOKEN, relayToken: RELAY_BEARER_TOKEN }),
      hostFetch: host.hostFetch,
      relayFetch: { async fetch(request) {
        relayed.push(`${request.method} ${new URL(request.url).pathname}`);
        expect(request.headers.get("authorization")).toBe(`Bearer ${RELAY_BEARER_TOKEN}`);
        expect(request.headers.get("authorization")).not.toContain(HOST_API_TOKEN);
        return Response.json({ ok: true });
      } },
      now: () => nowMs,
    });
    const invocation = makeInvocation(profileId, { phase, runId: `run_tf_${phase}` });
    const control = makeControl(invocation.runId, nowMs);
    await driver.withTask(invocation, control, makeApproval(nowMs), async (_receipt, transport) => {
      const root = `https://opentofu-runner.internal/runs/${invocation.runId}`;
      expect((await transport.fetch(new Request("https://opentofu-runner.internal/healthz"))).status).toBe(200);
      if (phase === "source_sync") {
        expect((await transport.fetch(new Request(root + "/artifacts/source-archive"))).status).toBe(200);
        await expect(transport.fetch(new Request(root + "/artifacts/tfstate")))
          .rejects.toMatchObject({ code: "relay_unavailable" });
      } else {
        expect((await transport.fetch(new Request(root + "/source-archive/restore",
          { method: "PUT", body: "synthetic archive" }))).status).toBe(200);
        await expect(transport.fetch(new Request(root + "/artifacts/source-archive")))
          .rejects.toMatchObject({ code: "relay_unavailable" });
      }
      expect((await transport.fetch(new Request(root, { method: "POST", body: "{}" }))).status).toBe(200);
      await expect(transport.fetch(new Request(root + "/artifacts/tfplan")))
        .rejects.toMatchObject({ code: "relay_unavailable" });
      await expect(transport.fetch(new Request(root.replace(invocation.runId, "other"),
        { method: "POST", body: "{}" }))).rejects.toMatchObject({ code: "relay_unavailable" });
      return "done";
    });
    expect(host.resources.size).toBe(0);
    expect(relayed.some(path => path.endsWith(`/runs/${invocation.runId}`))).toBe(true);
  }
});

test("Takoform mutation relay permits lock preparation and forwards its marker only on Apply", async () => {
  const profileId = "oci-" + "d".repeat(64);
  const nowMs = Date.now();
  const host = createMockTakoformV2Host();
  const relayed: { method: string; path: string; digest: string | null }[] = [];
  const driver = createTakoformContainerDriver({
    hostOrigin: HOST_ORIGIN, profileId, imageRef: IMAGE_REF, imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN, imagePolicy: makeImagePolicy(),
    contextForRun: async () => ({ storage: new FakeDoStorage() }),
    resolveCredentials: async () => ({ connection: makeTakoformConnection(), token: HOST_API_TOKEN,
      relayToken: RELAY_BEARER_TOKEN }),
    hostFetch: host.hostFetch,
    relayFetch: { async fetch(request) {
      relayed.push({ method: request.method, path: new URL(request.url).pathname,
        digest: request.headers.get("x-takosumi-provider-lock-restore-digest") });
      return new Response("ok", { status: 200 });
    } },
    now: () => nowMs,
  });
  const invocation = makeInvocation(profileId, { phase: "apply", runId: "apply_1", planRunId: "plan_1" });
  await driver.withTask(invocation, makeControl(invocation.runId, nowMs), makeApproval(nowMs), async (_receipt, transport) => {
    expect((await transport.fetch(new Request("https://opentofu-runner.internal/runs/plan_1/provider-lockfile/restore", {
      method: "PUT", headers: { "content-type": "application/vnd.opentofu.lock.hcl" }, body: "lock-file",
    }))).status).toBe(200);
    expect((await transport.fetch(new Request("https://opentofu-runner.internal/runs/plan_1", {
      method: "POST", headers: { "x-takosumi-provider-lock-restore-digest": `sha256:${"e".repeat(64)}` }, body: "{}",
    }))).status).toBe(200);
  });
  expect(relayed).toEqual([
    { method: "PUT", path: "/v1/containers/cnt_1/runs/plan_1/provider-lockfile/restore", digest: null },
    { method: "POST", path: "/v1/containers/cnt_1/runs/plan_1", digest: `sha256:${"e".repeat(64)}` },
  ]);
});

test("TakoformContainerDriver launches private Container/2.0.0/ (async 202 + poll), enforces secret hygiene, and guarantees teardown", async () => {
  const nowMs = Date.parse(TIME);
  const profileId = "oci-" + "b".repeat(64);
  const host = createMockTakoformV2Host({
    asyncCreate: true,
    asyncCreatePollsBeforeReady: 2,
    bumpGenerationBeforeFirstDelete: true,
    asyncDelete: true,
  });
  const relayRequests: Request[] = [];
  const registryAuthJson = JSON.stringify({ bearer: "oci_registry_pull_secret_only" });
  const runtimeSecret = "guest_runtime_secret_value";

  const driver = createTakoformContainerDriver({
    hostOrigin: HOST_ORIGIN,
    profileId,
    imageRef: IMAGE_REF,
    imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN,
    shutdownGraceSeconds: 45,
    imagePolicy: makeImagePolicy(),
    contextForRun: async () => ({ storage: new FakeDoStorage() }),
    resolveCredentials: async (): Promise<TakoformCustomerCredentials> => ({
      connection: makeTakoformConnection(),
      token: HOST_API_TOKEN,
      relayToken: RELAY_BEARER_TOKEN,
      registryAuthJson,
      runtimeSecrets: { RUNNER_AUDIT_KEY: runtimeSecret },
    }),
    hostFetch: host.hostFetch,
    relayFetch: {
      async fetch(req: Request) {
        relayRequests.push(req);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
    pollIntervalMs: 1,
    now: () => nowMs,
  });

  const invocation = makeInvocation(profileId);
  const result = await driver.withTask(
    invocation,
    makeControl(invocation.runId, nowMs),
    makeApproval(nowMs),
    async (receipt, transport) => {
      expect(receipt).toEqual({
        runId: invocation.runId,
        profileId,
        imageDigest: IMAGE_DIGEST,
        isolation: "single-run",
      });
      expect(host.resources.size).toBe(1);
      const health = await transport.fetch(new Request("https://opentofu-runner.internal/healthz"));
      expect(health.status).toBe(200);
      return "completed";
    },
  );
  expect(result).toBe("completed");
  // Guaranteed teardown succeeded even after a 409 generation-mismatch bump + async 202 delete.
  expect(host.resources.size).toBe(0);
  expect(host.deleteCalls).toHaveLength(2);
  expect(host.deleteCalls[0]!.generation).toBe("1");
  expect(host.deleteCalls[1]!.generation).toBe("2");

  // Verify Container/2.0.0/ spec conformance & strict secret hygiene.
  expect(host.createPayloads).toHaveLength(1);
  const created = host.createPayloads[0]!;
  const createdSerialized = JSON.stringify(created);
  expect(createdSerialized).not.toContain(HOST_API_TOKEN);
  expect(createdSerialized).not.toContain(RELAY_BEARER_TOKEN);
  expect(created.form).toBe(TAKOFORM_CONTAINER_FORM_URL);
  expect(created.spec).toMatchObject({
    image: IMAGE_REF,
    exposure: "private",
    port: 8080,
    cpu: 1,
    memoryMb: 1024,
    diskMb: 2048,
    shutdownGraceSeconds: 45,
    ephemeralInstance: false,
    egress: "internet",
    scaling: { minInstances: 1, maxInstances: 1 },
    healthCheck: { path: "/healthz", timeoutSeconds: 5, startupTimeoutSeconds: 60 },
    requiredSecrets: ["RUNNER_AUDIT_KEY"],
    registryAuthSecret: "RUNNER_REGISTRY_AUTH",
  });
  expect(created.privateInputs).toEqual({
    RUNNER_REGISTRY_AUTH: registryAuthJson,
    RUNNER_AUDIT_KEY: runtimeSecret,
  });
  // Relay uses distinct relayToken and never exposes the Takoform Host bearer token.
  expect(relayRequests).toHaveLength(1);
  expect(relayRequests[0]!.url).toBe(`${RELAY_ORIGIN}/v1/containers/cnt_1/healthz`);
  expect(relayRequests[0]!.headers.get("authorization")).toBe(`Bearer ${RELAY_BEARER_TOKEN}`);
  expect(relayRequests[0]!.headers.get("authorization")).not.toContain(HOST_API_TOKEN);
});

test("TakoformContainerDriver enforces private exposure, pinned digest, operator refusal, secret rules, and teardown on error/uncertain create", async () => {
  const nowMs = Date.parse(TIME);
  const profileId = "oci-" + "c".repeat(64);
  const invocation = makeInvocation(profileId);

  // 1. Rejects SSRF relayOrigin and non-customer computeProvider.
  expect(() =>
    createTakoformContainerDriver({
      hostOrigin: HOST_ORIGIN,
      profileId,
      imageRef: IMAGE_REF,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: "https://100.64.0.1",
      imagePolicy: makeImagePolicy(),
      contextForRun: async () => ({ storage: new FakeDoStorage() }),
      resolveCredentials: async () => ({
        connection: makeTakoformConnection(),
        token: HOST_API_TOKEN,
        relayToken: RELAY_BEARER_TOKEN,
      }),
    }),
  ).toThrow(TakoformContainerDriverError);

  const operatorHost = createMockTakoformV2Host();
  const operatorDriver = createTakoformContainerDriver({
    hostOrigin: HOST_ORIGIN,
    profileId,
    imageRef: IMAGE_REF,
    imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN,
    imagePolicy: makeImagePolicy(),
    contextForRun: async () => ({ storage: new FakeDoStorage() }),
    resolveCredentials: async () => ({
      connection: makeTakoformConnection(),
      token: HOST_API_TOKEN,
      relayToken: RELAY_BEARER_TOKEN,
    }),
    hostFetch: operatorHost.hostFetch,
    now: () => nowMs,
  });
  await expect(
    operatorDriver.withTask(
      makeInvocation(profileId, { computeProvider: "operator" }),
      makeControl(invocation.runId, nowMs),
      makeApproval(nowMs),
      async () => "never",
    ),
  ).rejects.toMatchObject({ code: "customer_compute_required" });
  expect(operatorHost.createPayloads).toHaveLength(0);

  // 1b. Rejects ephemeralInstance: true fail-closed before any Host HTTP call (Container/2.0.0 [CNT-6]).
  const ephemeralHost = createMockTakoformV2Host();
  expect(() =>
    createTakoformContainerDriver({
      hostOrigin: HOST_ORIGIN,
      profileId,
      imageRef: IMAGE_REF,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      ephemeralInstance: true,
      imagePolicy: makeImagePolicy(),
      contextForRun: async () => ({ storage: new FakeDoStorage() }),
      resolveCredentials: async () => ({
        connection: makeTakoformConnection(),
        token: HOST_API_TOKEN,
        relayToken: RELAY_BEARER_TOKEN,
      }),
      hostFetch: ephemeralHost.hostFetch,
      now: () => nowMs,
    }),
  ).toThrow(TakoformContainerDriverError);
  expect(ephemeralHost.createPayloads).toHaveLength(0);

  // 2. Rejects relayToken equal to or containing host token, reserved TAKOFORM_/CLOUDFLARE_ names, and runtimeSecrets containing host token.
  for (const badCreds of [
    { token: HOST_API_TOKEN, relayToken: HOST_API_TOKEN },
    { token: HOST_API_TOKEN, relayToken: `relay-${HOST_API_TOKEN}-suffix` },
    { token: HOST_API_TOKEN, relayToken: RELAY_BEARER_TOKEN, runtimeSecrets: { TAKOFORM_SECRET: "x" } },
    { token: HOST_API_TOKEN, relayToken: RELAY_BEARER_TOKEN, runtimeSecrets: { CLOUDFLARE_TOKEN: "x" } },
    { token: HOST_API_TOKEN, relayToken: RELAY_BEARER_TOKEN, runtimeSecrets: { RUNNER_KEY: HOST_API_TOKEN } },
    { token: HOST_API_TOKEN, relayToken: RELAY_BEARER_TOKEN, runtimeSecrets: { RUNNER_KEY: `bearer ${HOST_API_TOKEN}` } },
  ]) {
    const h = createMockTakoformV2Host();
    const d = createTakoformContainerDriver({
      hostOrigin: HOST_ORIGIN,
      profileId,
      imageRef: IMAGE_REF,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: makeImagePolicy(),
      contextForRun: async () => ({ storage: new FakeDoStorage() }),
      resolveCredentials: async () => ({ connection: makeTakoformConnection(), ...badCreds }),
      hostFetch: h.hostFetch,
      now: () => nowMs,
    });
    const err = await d
      .withTask(invocation, makeControl(invocation.runId, nowMs), makeApproval(nowMs), async () => "never")
      .catch((e) => e);
    expect(err).toBeInstanceOf(TakoformContainerDriverError);
    expect((err as TakoformContainerDriverError).code).toBe("invalid_configuration");
    expect((err as Error).message).not.toContain(HOST_API_TOKEN);
    expect(h.createPayloads).toHaveLength(0);
  }

  // 3. Guarantees teardown when `use()` throws an error, without masking the error.
  const errHost = createMockTakoformV2Host();
  const errDriver = createTakoformContainerDriver({
    hostOrigin: HOST_ORIGIN,
    profileId,
    imageRef: IMAGE_REF,
    imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN,
    imagePolicy: makeImagePolicy(),
    contextForRun: async () => ({ storage: new FakeDoStorage() }),
    resolveCredentials: async () => ({
      connection: makeTakoformConnection(),
      token: HOST_API_TOKEN,
      relayToken: RELAY_BEARER_TOKEN,
    }),
    hostFetch: errHost.hostFetch,
    now: () => nowMs,
  });
  await expect(
    errDriver.withTask(invocation, makeControl(invocation.runId, nowMs), makeApproval(nowMs), async () => {
      expect(errHost.resources.size).toBe(1);
      throw new Error("boom_inside_run");
    }),
  ).rejects.toThrow("boom_inside_run");
  expect(errHost.resources.size).toBe(0);
  expect(errHost.deleteCalls).toHaveLength(1);

  // 4. Uncertain create (network error or 503 after Host persisted resource) reconciles & deletes it.
  for (const fault of [{ throwCreateAfterPersist: true }, { failCreateAfterPersistStatus: 503 }]) {
    const faultHost = createMockTakoformV2Host(fault);
    const faultDriver = createTakoformContainerDriver({
      hostOrigin: HOST_ORIGIN,
      profileId,
      imageRef: IMAGE_REF,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: makeImagePolicy(),
      contextForRun: async () => ({ storage: new FakeDoStorage() }),
      resolveCredentials: async () => ({
        connection: makeTakoformConnection(),
        token: HOST_API_TOKEN,
        relayToken: RELAY_BEARER_TOKEN,
      }),
      hostFetch: faultHost.hostFetch,
      now: () => nowMs,
    });
    await expect(
      faultDriver.withTask(invocation, makeControl(invocation.runId, nowMs), makeApproval(nowMs), async () => "never"),
    ).rejects.toMatchObject({ code: "launch_unconfirmed" });
    expect(faultHost.resources.size).toBe(0);
    expect(faultHost.deleteCalls).toHaveLength(1);
  }

  // 5. Rogue Host returning public exposure, output.url, or mismatched digest fails closed AND tears down.
  for (const tamper of [
    { tamperExposurePublic: true },
    { tamperOutputUrl: "https://public.takoform-customer.example" },
    { tamperImageDigest: `sha256:${"f".repeat(64)}` },
  ]) {
    const rogueHost = createMockTakoformV2Host(tamper);
    const rogueDriver = createTakoformContainerDriver({
      hostOrigin: HOST_ORIGIN,
      profileId,
      imageRef: IMAGE_REF,
      imageDigest: IMAGE_DIGEST,
      relayOrigin: RELAY_ORIGIN,
      imagePolicy: makeImagePolicy(),
      contextForRun: async () => ({ storage: new FakeDoStorage() }),
      resolveCredentials: async () => ({
        connection: makeTakoformConnection(),
        token: HOST_API_TOKEN,
        relayToken: RELAY_BEARER_TOKEN,
      }),
      hostFetch: rogueHost.hostFetch,
      now: () => nowMs,
    });
    await expect(
      rogueDriver.withTask(invocation, makeControl(invocation.runId, nowMs), makeApproval(nowMs), async () => "never"),
    ).rejects.toMatchObject({ code: "image_untrusted" });
    expect(rogueHost.resources.size).toBe(0);
    expect(rogueHost.deleteCalls).toHaveLength(1);
  }

  // 6. Pre-launch duplicate resource refuses creating a second container.
  const dupHost = createMockTakoformV2Host();
  const invDigest = await stableJsonDigest(invocation);
  dupHost.resources.set("res_existing", {
    uid: "res_existing",
    form: TAKOFORM_CONTAINER_FORM_URL,
    name: `tks-tf-${invDigest.slice(7, 39)}`,
    clientReference: invDigest,
    generation: 1,
    phase: "idle",
    spec: { image: IMAGE_REF, exposure: "private", egress: "internet" },
    observed: { exists: true, ready: true, exposure: "private", activeImageDigest: IMAGE_DIGEST },
    output: { containerId: "cnt_existing" },
  });
  const dupDriver = createTakoformContainerDriver({
    hostOrigin: HOST_ORIGIN,
    profileId,
    imageRef: IMAGE_REF,
    imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN,
    imagePolicy: makeImagePolicy(),
    contextForRun: async () => ({ storage: new FakeDoStorage() }),
    resolveCredentials: async () => ({
      connection: makeTakoformConnection(),
      token: HOST_API_TOKEN,
      relayToken: RELAY_BEARER_TOKEN,
    }),
    hostFetch: dupHost.hostFetch,
    now: () => nowMs,
  });
  await expect(
    dupDriver.withTask(invocation, makeControl(invocation.runId, nowMs), makeApproval(nowMs), async () => "never"),
  ).rejects.toMatchObject({ code: "duplicate_instance" });
  expect(dupHost.createPayloads).toHaveLength(0);
});

test("ownerRunnerComposition and takoformCustomerRunnerComposition run OpenTofu plan end-to-end with zero env.RUNNER dependency", async () => {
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
  const controlStore = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const ownershipStore = new D1AppOwnershipStore(db, controlStore);
  const connection = makeTakoformConnection();
  await controlStore.putConnection(connection);

  const imagePolicy = makeImagePolicy();
  const approved = await proposeD1CustomerRunner(
    db,
    {
      connectionId: connection.id,
      ownerAccountId: OWNER,
      workspaceId: WORKSPACE,
      executorId: EXECUTOR_ID,
      imageDigest: IMAGE_DIGEST,
    },
    {
      canRunInWorkspace: async (accountId, workspaceId) =>
        accountId === OWNER && workspaceId === WORKSPACE,
      imagePolicy,
    },
  );

  const storage = new FakeDoStorage();
  const stateBucket = new MemoryR2Bucket();
  const artifactsBucket = new MemoryR2Bucket();
  const sourceBucket = new MemoryR2Bucket();
  const host = createMockTakoformV2Host();
  const nowMs = Date.now();
  const planBytes = new TextEncoder().encode("synthetic-opentofu-plan-binary");
  const planJsonBytes = new TextEncoder().encode(JSON.stringify({ resource_changes: [] }));

  const planDigest = sha256(planBytes);
  const relayFetch = {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/healthz")) {
        return Response.json({ ok: true });
      }
      if (request.method === "PUT" && url.pathname.endsWith("/source-archive/restore")) {
        await request.arrayBuffer();
        return Response.json({ ok: true });
      }
      const runMatch = /\/runs\/([^/]+)$/u.exec(url.pathname);
      if (request.method === "POST" && runMatch) {
        const runId = decodeURIComponent(runMatch[1]!);
        await request.text();
        return Response.json({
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
      if (request.method === "GET" && url.pathname.endsWith("/artifacts/tfplan")) {
        return new Response(planBytes, { status: 200 });
      }
      if (request.method === "GET" && url.pathname.endsWith("/artifacts/tfplan-json")) {
        return new Response(planJsonBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  };

  // Poison env.RUNNER to prove zero dependency on operator OpenTofuRunnerObject.
  const baseEnv = {
    TAKOSUMI_CONTROL_DB: db,
    R2_STATE: stateBucket as unknown as R2Bucket,
    R2_ARTIFACTS: artifactsBucket as unknown as R2Bucket,
    R2_SOURCE: sourceBucket as unknown as R2Bucket,
    TAKOSUMI_SECRET_STORE_PASSPHRASE: PASSPHRASE,
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: authority.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: authority.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: authority.executorArtifact.digest,
    RUNNER: {
      idFromName() {
        throw new Error("operator env.RUNNER must never be used for customer Takoform Containers");
      },
      get() {
        throw new Error("operator env.RUNNER must never be used for customer Takoform Containers");
      },
    },
  } as unknown as CloudflareWorkerEnv;

  const {
    id: _defaultId,
    executorId: _defaultExecutorId,
    executionEvidenceAuthority: _defaultAuthority,
    ...baseProfile
  } = createDefaultRunnerProfiles(1)[0]!;

  // Verify both ownerRunnerComposition (customer_runner_registration.ts) and takoformCustomerRunnerComposition build cleanly.
  const ownerComposed = ownerRunnerComposition(
    baseEnv,
    [
      {
        approved,
        profile: baseProfile,
        takoform: {
          hostOrigin: HOST_ORIGIN,
          imageRef: IMAGE_REF,
          relayOrigin: RELAY_ORIGIN,
          resolveCredentials: async () => ({
            connection,
            token: HOST_API_TOKEN,
            relayToken: RELAY_BEARER_TOKEN,
          }),
          hostFetch: host.hostFetch,
          relayFetch,
          now: () => nowMs,
        },
        imagePolicy,
        canRunInWorkspace: async (accountId, workspaceId) =>
          accountId === OWNER && workspaceId === WORKSPACE,
        authorize: async () => makeApproval(nowMs),
      },
    ],
    storage,
  );
  expect(ownerComposed.profiles).toHaveLength(1);
  expect(ownerComposed.profiles[0]!.id).toBe(approved.profileId);

  const dedicatedComposed = takoformCustomerRunnerComposition(
    baseEnv,
    [
      {
        approved,
        profile: baseProfile,
        takoform: {
          hostOrigin: HOST_ORIGIN,
          imageRef: IMAGE_REF,
          relayOrigin: RELAY_ORIGIN,
          resolveCredentials: async () => ({
            connection,
            token: HOST_API_TOKEN,
            relayToken: RELAY_BEARER_TOKEN,
          }),
          hostFetch: host.hostFetch,
          relayFetch,
          now: () => nowMs,
        },
        imagePolicy,
        canRunInWorkspace: async (accountId, workspaceId) =>
          accountId === OWNER && workspaceId === WORKSPACE,
        authorize: async () => makeApproval(nowMs),
      },
    ],
    storage,
  );
  const envWithRunner = {
    ...baseEnv,
    TAKOSUMI_ENABLED_RUNNER_PROFILES: `opentofu-default,${approved.profileId}`,
    TAKOSUMI_RUNNER_HOST_COMPOSITION: dedicatedComposed,
  } as CloudflareWorkerEnv;
  const serviceOptions = deployControlServiceOptions(envWithRunner);
  const executors = await resolveD1RunnerExecutors(db, serviceOptions);
  expect(executors.has(EXECUTOR_ID)).toBe(true);
  expect(executors.get(EXECUTOR_ID)!.computeProvider).toBe("customer");

  const { capsule, snapshot } = await seedCapsuleModel(controlStore, {
    workspaceId: WORKSPACE,
    environment: "preview",
    requiredProviders: [],
    installConfig: { runnerId: approved.profileId },
  });
  const sourceArchiveBytes = new TextEncoder().encode("mock-source-archive-tar-zst");
  const sourceArchiveDigest = sha256(sourceArchiveBytes);
  await controlStore.putSourceSnapshot({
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
    store: controlStore,
    appOwnership: ownershipStore,
    runnerProfiles: serviceOptions.runnerProfiles,
    runnerExecutors: executors,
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
  const finishedPlan = await controller.runQueuedPlan(planRun.id);
  expect(finishedPlan.status).toBe("succeeded");
  // Container/2.0.0/ was created, used for the plan, and cleanly deleted afterward.
  expect(host.createPayloads).toHaveLength(1);
  expect(host.deleteCalls).toHaveLength(1);
  expect(host.resources.size).toBe(0);

  // Confirm encrypted plan artifact was persisted by connection_run_relay.ts with no plaintext leakage.
  const crypto = StateArtifactCrypto.fromEnv(baseEnv);
  expect(crypto).toBeDefined();
  expect([...artifactsBucket.objects.keys()].some((k) => k.endsWith(".enc"))).toBe(true);

  // Also verify direct takoformCustomerContainerLauncher works with d1ConnectionRunnerComposition.
  const directLauncher = takoformCustomerContainerLauncher(baseEnv, {
    hostOrigin: HOST_ORIGIN,
    profileId: approved.profileId,
    imageRef: IMAGE_REF,
    imageDigest: IMAGE_DIGEST,
    relayOrigin: RELAY_ORIGIN,
    imagePolicy,
    contextForRun: async (runId) => runOwnerReceiptContext(storage, WORKSPACE, runId),
    resolveCredentials: async () => ({
      connection,
      token: HOST_API_TOKEN,
      relayToken: RELAY_BEARER_TOKEN,
    }),
    hostFetch: host.hostFetch,
    relayFetch,
  });
  const directComposed = await d1ConnectionRunnerComposition(db, [
    {
      target: approved.target,
      profile: {
        ...baseProfile,
        executionEvidenceAuthority: {
          ...authority,
          executorArtifact: { digest: IMAGE_DIGEST as `sha256:${string}`, immutable: true },
        },
      },
      host: {
        withIsolatedRunner: directLauncher.withIsolatedRunner,
        imagePolicy,
        canRunInWorkspace: async () => true,
        authorize: async () => makeApproval(nowMs),
      },
    },
  ]);
  expect(directComposed.executors?.has(EXECUTOR_ID)).toBe(true);
});
