import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { createDefaultRunnerProfiles } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { createCustomerRunnerHost, type CustomerRunnerHostContext, type CustomerRunnerHostEnv } from "../../../deploy/cloudflare/customer-runner-host.ts";
import { forwardCustomerRunner, receiveCustomerRunner, runnerLinkPin, type RunnerLinkEnv } from "../../../deploy/cloudflare/customer-runner-link.ts";
import { enrolledRemoteConnection, remoteConnectionLauncher } from "../../../worker/src/remote_connection_runner.ts";
import { remoteRunnerApproval } from "../../../worker/src/remote_runner_approval.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import type { ContainerHostContext } from "../../../worker/src/connection_run_relay.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority } from "../../helpers/deploy-control/model_fixture.ts";

const controlAccount = "a".repeat(32);
const customerAccount = "b".repeat(32);
const linkId = "c".repeat(32);
const controlOrigin = "https://runner-control.example.test";
const customerOrigin = "https://runner-customer.example.test";
const controlIssuer = "https://control-team.cloudflareaccess.com";
const customerIssuer = "https://customer-team.cloudflareaccess.com";
const controlAudience = "1".repeat(64);
const customerAudience = "2".repeat(64);
const controlClientId = "3".repeat(32) + ".access";
const customerClientId = "4".repeat(32) + ".access";
const controlSecret = "5".repeat(64);
const customerSecret = "6".repeat(64);
const profileId = "oci-" + "7".repeat(64);
const imageDigest = authority.executorArtifact.digest;
const imageName = "runner";
const runId = "sync_link_1";
const archiveRef = "apps/cap_link/sources/source_link/snapshots/snap_link/source.tar.zst";
const archiveBytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]);
const archiveDigest = `sha256:${createHash("sha256").update(archiveBytes).digest("hex")}`;
const resolvedCommit = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";

class MemoryStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string) { return this.values.get(key) as T | undefined; }
  async put<T>(key: string, value: T) { this.values.set(key, value); }
  async delete(key: string) { return this.values.delete(key); }
  async list<T>(options?: { prefix?: string }) {
    return new Map([...this.values].filter(([key]) => key.startsWith(options?.prefix ?? ""))) as Map<string, T>;
  }
  async transaction<T>(operation: (storage: MemoryStorage) => Promise<T>) { return operation(this); }
  async sync() {}
  async getAlarm() { return null; }
  async setAlarm(_at: number | Date) {}
}

class MemoryBucket {
  readonly objects = new Map<string, Uint8Array>();
  object(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { key, size: bytes.byteLength, etag: "test", customMetadata: {},
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes.slice()); controller.close(); } }),
      arrayBuffer: async () => bytes.slice().buffer } : null;
  }
  async put(key: string, input: ArrayBuffer | ArrayBufferView | ReadableStream | string | null) {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input)
      : input === null ? new Uint8Array() : input instanceof ArrayBuffer ? new Uint8Array(input)
      : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(await new Response(input).arrayBuffer());
    this.objects.set(key, bytes.slice());
    return this.object(key)!;
  }
  async get(key: string) { return this.object(key); }
  async head(key: string) { return this.object(key); }
  async delete(key: string) { this.objects.delete(key); }
}

function base64url(value: string | Uint8Array) {
  return Buffer.from(value).toString("base64url");
}
function accessKey() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const kid = crypto.randomUUID();
  return {
    kid,
    public: { ...jwk, kid, alg: "RS256", use: "sig", key_ops: ["verify"] },
    jwt(issuer: string, audience: string, commonName: string) {
      const now = Math.floor(Date.now() / 1000);
      const input = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))}.${base64url(JSON.stringify({
        type: "app", iss: issuer, aud: [audience], common_name: commonName, sub: "", iat: now, exp: now + 60,
      }))}`;
      return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
    },
  };
}

function linkEnv(input: { local: "control" | "customer"; accountId: string; peerAccountId: string;
  origin: string; peerOrigin: string; access: RunnerLinkEnv["RUNNER_LINK_CONFIG"]; clientId: string;
  peerClientId: string; secret: string; privateFetch: (request: Request) => Promise<Response> }): RunnerLinkEnv {
  const config = {
    local: input.local,
    accountId: input.accountId,
    peerAccountId: input.peerAccountId,
    origin: input.origin,
    peerOrigin: input.peerOrigin,
    linkId,
    access: { issuer: input.access, audience: input.local === "control" ? controlAudience : customerAudience,
      clientId: input.clientId },
    peerAccess: { issuer: input.local === "control" ? customerIssuer : controlIssuer,
      audience: input.local === "control" ? customerAudience : controlAudience, clientId: input.peerClientId },
  };
  return { RUNNER_LINK_PIN: "", RUNNER_LINK_CONFIG: JSON.stringify(config), RUNNER_LINK_SECRET: input.secret,
    RUNNER_LINK_PRIVATE: { fetch: input.privateFetch } };
}

test("two-account Runner Link carries the normal Runner flow both ways and rejects revoked authority", async () => {
  const controlKeys = accessKey();
  const customerKeys = accessKey();
  const linkExchanges: Array<{ sender: string; receiver: string; issuer: string; audience: string; clientId: string }> = [];
  const routeTrace: string[] = [];
  let controlEnv!: RunnerLinkEnv;
  let customerEnv!: RunnerLinkEnv;
  let host!: { fetch(request: Request): Promise<Response> };
  let revoked = false;
  let authorityAccount = customerAccount;
  let starts = 0;
  let destroys = 0;
  let calls = 0;
  const taskInvocation = {
    connectionId: "connection_link", ownerAccountId: "owner_link", workspaceId: "workspace_link",
    executorId: "executor_link", imageDigest, capsuleId: "capsule_link", planRunId: runId,
    requestedBy: "owner_link", runId, phase: "source_sync" as const, profileId,
    connectionRevision: "revision_link", sourceId: "source_link",
    sourceUrl: "https://repo.example.test/app.git", sourceRef: "main", sourcePath: ".", sourceArchiveRef: archiveRef,
  };
  const taskDigest = await stableJsonDigest(taskInvocation);
  const controlAuthority = async (request: Request) => {
    const url = new URL(request.url);
    routeTrace.push(`control-private ${request.method} ${url.pathname}`);
    const body = await request.json() as { profileId?: string; invocationDigest?: string };
    if (revoked) return new Response(null, { status: 403 });
    const profile = { nonce: "", enrollmentCurrent: true, profileId, imageDigest, imageName,
      instance: "lite", launchAuthority: "private-container-host-v1", accountId: authorityAccount };
    if (url.pathname.endsWith("/profile")) return Response.json({ ...profile, nonce: (body as { nonce: string }).nonce });
    if (body.invocationDigest !== taskDigest) return new Response(null, { status: 403 });
    return Response.json({ ...profile, nonce: (body as { nonce: string }).nonce, leaseCurrent: true,
      invocationDigest: taskDigest, invocation: taskInvocation,
      executionApproved: true, spendingApproved: true, approvalId: "approval_link", expiresAt: Date.now() + 120_000 });
  };
  controlEnv = linkEnv({ local: "control", accountId: controlAccount, peerAccountId: customerAccount,
    origin: controlOrigin, peerOrigin: customerOrigin, access: controlIssuer,
    clientId: customerClientId, peerClientId: controlClientId, secret: controlSecret,
    privateFetch: controlAuthority });
  customerEnv = linkEnv({ local: "customer", accountId: customerAccount, peerAccountId: controlAccount,
    origin: customerOrigin, peerOrigin: controlOrigin, access: customerIssuer,
    clientId: controlClientId, peerClientId: customerClientId, secret: customerSecret,
    privateFetch: async (request) => {
      const reply = await host.fetch(request);
      routeTrace.push(`customer-private ${request.method} ${new URL(request.url).pathname} ${reply.status}`);
      return reply;
    } });

  const pin = await runnerLinkPin(controlEnv.RUNNER_LINK_CONFIG, customerEnv.RUNNER_LINK_CONFIG);
  controlEnv = { ...controlEnv, RUNNER_LINK_PIN: pin };
  customerEnv = { ...customerEnv, RUNNER_LINK_PIN: pin };

  const fetchKeys: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.pathname !== "/cdn-cgi/access/certs") return new Response(null, { status: 404 });
    const key = url.origin === controlIssuer ? controlKeys.public :
      url.origin === customerIssuer ? customerKeys.public : undefined;
    return key ? Response.json({ keys: [key] }) : new Response(null, { status: 404 });
  };
  const crossAccount = (sender: RunnerLinkEnv, receiver: RunnerLinkEnv, receiverKeys: ReturnType<typeof accessKey>) =>
    async (request: Request) => {
      const senderConfig = JSON.parse(sender.RUNNER_LINK_CONFIG) as { peerOrigin: string };
      const receiverConfig = JSON.parse(receiver.RUNNER_LINK_CONFIG) as { origin: string; access: { issuer: string; audience: string; clientId: string } };
      expect(new URL(request.url).origin).toBe(senderConfig.peerOrigin);
      expect(request.headers.get("cf-access-client-id")).toBe(receiverConfig.access.clientId);
      expect(request.headers.get("cf-access-client-secret")).toBe(sender.RUNNER_LINK_SECRET);
      linkExchanges.push({ sender: JSON.parse(sender.RUNNER_LINK_CONFIG).local,
        receiver: JSON.parse(receiver.RUNNER_LINK_CONFIG).local, issuer: receiverConfig.access.issuer,
        audience: receiverConfig.access.audience, clientId: receiverConfig.access.clientId });
      const headers = new Headers(request.headers);
      headers.set("cf-access-jwt-assertion", receiverKeys.jwt(receiverConfig.access.issuer,
        receiverConfig.access.audience, request.headers.get("cf-access-client-id")!));
      const forwarded = new Request(receiverConfig.origin + "/v1/runner-link", {
        method: "POST", headers, signal: request.signal,
        ...(request.body ? { body: request.body, duplex: "half" as const } : {}),
      });
      const reply = await receiveCustomerRunner(forwarded, receiver, fetchKeys);
      routeTrace.push(`${JSON.parse(sender.RUNNER_LINK_CONFIG).local}->${JSON.parse(receiver.RUNNER_LINK_CONFIG).local} ${request.headers.get("x-runner-operation")} ${reply.status}`);
      return reply;
    };

  const sourceBucket = new MemoryBucket();
  const runStorage = new MemoryStorage();
  const guest = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return Response.json({ ok: true });
    if (path === `/runs/${runId}` && request.method === "POST") {
      calls++;
      return Response.json({ runId, action: "source_sync", status: "succeeded", exitCode: 0,
        resolvedCommit, repositoryModules: { status: "ready", scopePath: ".", modules: [] },
        sourceArchive: { kind: "runner-local", ref: archiveRef,
          digest: archiveDigest, contentType: "application/zstd", sizeBytes: archiveBytes.byteLength } });
    }
    if (path === `/runs/${runId}/artifacts/source-archive` && request.method === "GET")
      return new Response(archiveBytes.slice(), { headers: { "content-type": "application/zstd" } });
    return Response.json({ error: "unexpected guest request" }, { status: 500 });
  };
  const container = {
    images: { [imageName]: `registry.cloudflare.com/${customerAccount}/runner@${imageDigest}` },
    running: false,
    start() { starts++; this.running = true; },
    getTcpPort(port: number) { expect(port).toBe(8080); return { fetch: guest }; },
    async destroy() { destroys++; this.running = false; },
  };
  const hostStorage = new MemoryStorage();
  const ownerBinding = { fetch: (request: Request) =>
    forwardCustomerRunner(request, customerEnv, crossAccount(customerEnv, controlEnv, controlKeys)) };
  class Base { constructor(_ctx: CustomerRunnerHostContext, _env: CustomerRunnerHostEnv) {} }
  const Host = createCustomerRunnerHost(Base);
  host = new Host({ container, storage: hostStorage } as unknown as CustomerRunnerHostContext, {
    CUSTOMER_RUNNER_OWNER: ownerBinding,
    CUSTOMER_RUNNER_IMAGE_NAME: imageName,
    CUSTOMER_RUNNER_IMAGE_DIGEST: imageDigest,
    CUSTOMER_RUNNER_INSTANCE: "lite",
    CUSTOMER_RUNNER_ENABLE_INTERNET: "false",
    CUSTOMER_RUNNER_LAUNCH_AUTHORITY: "private-container-host-v1",
    CUSTOMER_RUNNER_ACCOUNT_ID: customerAccount,
  });

  const client = { fetch: (request: Request) =>
    forwardCustomerRunner(request, controlEnv, crossAccount(controlEnv, customerEnv, customerKeys)) };
  const remote = { origin: "https://customer-runner.internal", client, profileId, imageDigest,
    launchAuthority: "private-container-host-v1" as const, accountId: customerAccount, imageName,
    contextForRun: async () => ({ storage: runStorage }) as ContainerHostContext };
  const enrolled = enrolledRemoteConnection({} as CloudflareWorkerEnv, remote);
  expect(enrolled.launchVerifier.verifyBeforeRegistration).toBe(true);
  expect(await enrolled.launchVerifier.verify()).toBe(true);

  const launch = remoteConnectionLauncher({ R2_SOURCE: sourceBucket, R2_STATE: new MemoryBucket(),
    R2_ARTIFACTS: new MemoryBucket(), TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_EXECUTION_HOST: { fetch: async () => { throw new Error("unexpected default execution"); } },
  } as unknown as CloudflareWorkerEnv, remote);
  const approvalControl = { runLease: { runId, leaseToken: "synthetic-run-lease" }, deadlineAt: Date.now() + 60_000 };
  const approval = await remoteRunnerApproval({ origin: remote.origin, client })(taskInvocation, approvalControl as never);
  expect(approval).toMatchObject({ executionApproved: true, spendingApproved: true, approvalId: "approval_link" });
  const control = { ...approvalControl, approvalExpiresAt: approval.expiresAt, checkClaim: async () => {} };
  const runnerProfile = { ...createDefaultRunnerProfiles(1)[0]!, id: profileId,
    executorId: "executor_link", executionEvidenceAuthority: authority };
  const result = await launch(taskInvocation, control as never, async (runner) => runner.sourceSync!({
    runId, workspaceId: "workspace_link", sourceId: "source_link", ownerCapsuleId: "capsule_link",
    actorAccountId: "owner_link", runnerProfileId: profileId, runnerProfile,
    source: { url: taskInvocation.sourceUrl, ref: "main", path: "." }, archiveRef,
  }), approval);
  expect(result.resolvedCommit).toBe(resolvedCommit);
  expect(sourceBucket.objects.get(archiveRef)).toEqual(archiveBytes);
  expect({ calls, starts, destroys }).toEqual({ calls: 1, starts: 1, destroys: 1 });
  expect(linkExchanges.some((x) => x.sender === "control" && x.receiver === "customer")).toBe(true);
  expect(linkExchanges.some((x) => x.sender === "customer" && x.receiver === "control")).toBe(true);
  expect(new Set(linkExchanges.map((x) => x.issuer))).toEqual(new Set([controlIssuer, customerIssuer]));
  expect(new Set(linkExchanges.map((x) => x.audience))).toEqual(new Set([controlAudience, customerAudience]));
  expect(new Set(linkExchanges.map((x) => x.clientId))).toEqual(new Set([controlClientId, customerClientId]));
  expect(routeTrace).toContain(`control->customer POST /v1/tasks/${(await stableJsonDigest(taskInvocation)).slice(7)}/open 201`);
  expect(routeTrace).toContain(`control->customer POST /v1/tasks/${(await stableJsonDigest(taskInvocation)).slice(7)}/retire 204`);
  expect(routeTrace.some((line) => line.includes("customer->control POST /v1/runner-owner/task 200"))).toBe(true);

  // An accidentally swapped owner binding must not disclose a task from
  // another customer to the remote host, even to a valid service token.
  authorityAccount = "9".repeat(32);
  const mismatch = await ownerBinding.fetch(new Request("https://customer-runner-owner.internal/v1/runner-owner/task", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ invocationDigest: taskDigest, nonce: crypto.randomUUID() }),
  }));
  expect(mismatch.status).toBe(403);
  expect(await mismatch.text()).toBe("");
  authorityAccount = customerAccount;
  revoked = true;
  expect(await enrolled.launchVerifier.verify()).toBe(false);
  expect(starts).toBe(1);
});
