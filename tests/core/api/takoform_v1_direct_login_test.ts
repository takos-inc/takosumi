import { describe, expect, test } from "bun:test";
import {
  createTakoformV1DirectLoginService,
  createTakoformV1DirectLoginServiceFromEnv,
  TAKOFORM_V1_LOGIN_STATE_SECRET_ENV,
  TAKOFORM_V1_PRESET_HOSTS_ENV,
  TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
  TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
  parseTakoformV1PresetHosts,
  validateTakoformV1Origin,
  verifyApprovedTakoformV1Allowance,
  type TakoformV1ApprovedAllowance,
} from "../../../core/api/takoform_v1_direct_login.ts";
import { createTakosumiService } from "../../../core/bootstrap.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../providers/registry.ts";
import { handleAuthenticatedControlRoute } from "../../../accounts/service/src/control-routes.ts";
import type { ControlPlaneOperations } from "../../../accounts/service/src/control-operations.ts";
import { InMemoryAccountsStore } from "../../../accounts/service/src/store.ts";
import { InMemoryOpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../core/adapters/secret-store/memory.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";

const origin = "https://host.example";
const baseUrl = `${origin}/v1`;
const secret = "takoform-v1-direct-login-test-secret-key-32bytes!";
const approval: TakoformV1ApprovedAllowance = {
  hostOrigin: origin,
  id: "alw_1",
  principal: "org_1",
  method: "https://host.example/payment-methods/postpaid/1.0.0",
  asset: "USD",
  maximumAmount: "10.00",
  chargeAllowed: true,
  offering: { id: "off_1", revision: "rev_1" },
};
const nowMs = Date.parse("2026-12-08T18:00:00Z");
const json = (value: unknown) => new Response(JSON.stringify(value), {
  headers: { "content-type": "application/json" },
});

function hostFetch(overrides: {
  readonly principal?: string;
  readonly allowance?: Record<string, unknown>;
  readonly offering?: Record<string, unknown>;
  readonly discovery?: Record<string, unknown>;
} = {}) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    expect(init?.redirect).toBe("manual");
    if (url === `${origin}/.well-known/takoform`) return json({
      api: "takoform.com/v1", baseUrl, login: true, name: "Test Host",
      settlement: { paymentMethods: [{ method: approval.method, asset: "USD", billingModel: "postpaid" }] },
      ...overrides.discovery,
    });
    if (url === `${baseUrl}/login`) return json({
      id: "login_1", status: "pending", pollSecret: "poll_secret_1",
      userCode: "ABCD-1234", verificationUrl: `${origin}/verify`,
      expiresAt: "2026-12-08T18:10:00Z",
    });
    if (url === `${baseUrl}/login/login_1/poll`) return json({
      status: "approved", credential: { scheme: "Bearer", token: "tf_token_1" },
    });
    if (url === `${baseUrl}/me`) return json({ principal: overrides.principal ?? "org_1", label: null });
    if (url === `${baseUrl}/allowances/alw_1`) return json({
      id: "alw_1", status: "active", method: approval.method, asset: "USD",
      maxAmount: "10.00", availableAmount: "8.00", windowSeconds: null,
      stoppedAt: null, ...overrides.allowance,
    });
    if (url === `${baseUrl}/offerings/off_1/revisions/rev_1`) return json({
      id: "off_1", revision: "rev_1", pricing: "metered", asset: "USD",
      acceptedMethods: [approval.method], ...overrides.offering,
    });
    throw new Error(`Unexpected ${method} ${url}`);
  };
  return { calls, fetchImpl };
}

function service(fetchImpl: typeof fetch) {
  return createTakoformV1DirectLoginService({
    stateSecret: secret,
    credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
    fetchImpl,
    now: () => nowMs,
  });
}

describe("Takoform v1 login and explicit Allowance binding", () => {
  test("bootstrap routes Direct Login and authenticated Host reads through the injected Vault fetch", async () => {
    const calls: Array<{ url: string; method: string; authorization: string | null; body?: unknown }> = [];
    const vaultFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      calls.push({ url, method, authorization: headers.get("authorization"),
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === `${origin}/.well-known/takoform`) return json({
        api: "takoform.com/v1", baseUrl, login: true,
        settlement: { paymentMethods: [{ method: approval.method, asset: "USD", billingModel: "postpaid" }] },
      });
      if (url === `${baseUrl}/login`) return json({
        id: "login_1", status: "pending", pollSecret: "poll_secret_1",
        userCode: "ABCD-1234", verificationUrl: `${origin}/verify`,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      if (url === `${baseUrl}/login/login_1/poll`) return json({
        status: "approved", credential: { scheme: "Bearer", token: "tf_token_1" },
      });
      if (url === `${baseUrl}/me`) return json({ principal: "org_1", label: null });
      if (url === `${baseUrl}/allowances/alw_1`) return json({
        id: "alw_1", status: "active", method: approval.method, asset: "USD",
        maxAmount: "10.00", availableAmount: "8.00", windowSeconds: null, stoppedAt: null,
      });
      if (url === `${baseUrl}/offerings/off_1/revisions/rev_1`) return json({
        id: "off_1", revision: "rev_1", pricing: "metered", asset: "USD",
        acceptedMethods: [approval.method],
      });
      throw new Error(`Unexpected fixture Host request: ${method} ${url}`);
    };
    const built = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_TAKOFORM_V1_LOGIN_STATE_SECRET: secret,
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
      },
      opentofuControlStore: new InMemoryOpenTofuControlStore(),
      secretCrypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: secret }),
      vaultFetch,
    });
    const direct = built.operations.takoformV1DirectLogin;
    expect(direct).toBeDefined();
    const started = await direct!.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    const result = await direct!.poll({ subject: "user_1", state: started.state, approvedAllowance: approval });
    expect(result).toMatchObject({ status: "approved", allowanceId: "alw_1",
      request: { ownerAccountId: "user_1", values: { TAKOFORM_ALLOWANCE_ID: "alw_1" } } });
    expect(calls.map(({ url }) => url)).toEqual([
      `${origin}/.well-known/takoform`, `${baseUrl}/login`, `${baseUrl}/login/login_1/poll`,
      `${origin}/.well-known/takoform`, `${baseUrl}/me`, `${baseUrl}/allowances/alw_1`,
      `${baseUrl}/offerings/off_1/revisions/rev_1`,
    ]);
    expect(calls.find(({ url }) => url.endsWith("/poll"))?.body).toEqual({ pollSecret: "poll_secret_1" });
    expect(calls.filter(({ authorization }) => authorization !== null)).toEqual([
      { url: `${baseUrl}/me`, method: "GET", authorization: "Bearer tf_token_1" },
      { url: `${baseUrl}/allowances/alw_1`, method: "GET", authorization: "Bearer tf_token_1" },
      { url: `${baseUrl}/offerings/off_1/revisions/rev_1`, method: "GET", authorization: "Bearer tf_token_1" },
    ]);
  });

  test("validates public HTTPS origins and rejects monetary login presets", () => {
    expect(validateTakoformV1Origin("https://HOST.example/")).toBe(origin);
    for (const bad of ["", "http://host.example", "https://localhost", "https://127.0.0.1",
      "https://169.254.169.254", "https://10.0.0.1", "https://[::1]",
      "https://user:pass@host.example", `${origin}/path`, `${origin}/?q=1`,
      `${origin}/#hash`, "ftp://host.example", "not-a-url"]) {
      expect(() => validateTakoformV1Origin(bad)).toThrow();
    }
    expect(parseTakoformV1PresetHosts(undefined)).toEqual([]);
    expect(parseTakoformV1PresetHosts("   ")).toEqual([]);
    expect(() => parseTakoformV1PresetHosts("not-json")).toThrow();
    expect(() => parseTakoformV1PresetHosts("{}")).toThrow();
    expect(parseTakoformV1PresetHosts(JSON.stringify([{ id: "free", label: "Free", endpoint: origin }]))).toHaveLength(1);
    expect(parseTakoformV1PresetHosts(JSON.stringify([{
      id: "labeled", label: "Labeled", labels: { ja: "ラベル" }, endpoint: `${origin}/`,
    }]))).toEqual([{ id: "labeled", label: "Labeled", labels: { ja: "ラベル" }, endpoint: origin }]);
    expect(() => parseTakoformV1PresetHosts(JSON.stringify([{
      id: "money", label: "Money", endpoint: origin, defaultAllowanceLimit: "1.50",
    }]))).toThrow(/cannot configure a login Allowance/u);
    for (const retired of [
      "Takoserver ($1.50)",
      "Host $ 1.50 bonus",
      "Host with free credit",
      "Host Free Tier",
      "初回無料クレジット付き",
      "無料枠ありホスト",
    ]) {
      expect(() => parseTakoformV1PresetHosts(JSON.stringify([{
        id: "retired-main", label: retired, endpoint: origin,
      }]))).toThrow(/retired pricing copy/u);
      expect(() => parseTakoformV1PresetHosts(JSON.stringify([{
        id: "retired-loc", label: "Host", labels: { ja: retired }, endpoint: origin,
      }]))).toThrow(/retired pricing copy/u);
    }
    const workersDevEndpoint = "https://synthetic-host.example.workers.dev";
    expect(() => parseTakoformV1PresetHosts(JSON.stringify([{
      id: "wdev", label: "Staging Host", endpoint: workersDevEndpoint,
    }]))).toThrow(/cannot use workers\.dev/u);
    expect(() => parseTakoformV1PresetHosts(JSON.stringify([{
      id: "wdev-bare", label: "Staging Host", endpoint: "https://workers.dev",
    }]))).toThrow(/cannot use workers\.dev/u);
    expect(() => parseTakoformV1PresetHosts(JSON.stringify([{
      id: "wdev-aud",
      label: "Staging Host",
      endpoint: origin,
      federatedAudience: workersDevEndpoint,
    }]))).toThrow(/cannot use workers\.dev/u);
    expect(parseTakoformV1PresetHosts(JSON.stringify([{
      id: "wdev-aud",
      label: "Staging Host",
      endpoint: origin,
      federatedAudience: workersDevEndpoint,
    }]), { allowWorkersDev: true })).toEqual([{
      id: "wdev-aud",
      label: "Staging Host",
      endpoint: origin,
      federatedAudience: workersDevEndpoint,
    }]);
    expect(parseTakoformV1PresetHosts(JSON.stringify([{
      id: "wdev", label: "Staging Host", endpoint: workersDevEndpoint,
    }]), { allowWorkersDev: true })).toEqual([{
      id: "wdev", label: "Staging Host", endpoint: workersDevEndpoint,
    }]);
    expect(() => createTakoformV1DirectLoginServiceFromEnv({
      env: {
        TAKOSUMI_ENVIRONMENT: "production",
        TAKOSUMI_TAKOFORM_V1_LOGIN_STATE_SECRET: secret,
        TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: JSON.stringify([{
          id: "wdev", label: "Staging Host", endpoint: workersDevEndpoint,
        }]),
      },
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
    })).toThrow(/cannot use workers\.dev/u);
    expect(createTakoformV1DirectLoginServiceFromEnv({
      env: {
        TAKOSUMI_ENVIRONMENT: "staging",
        TAKOSUMI_TAKOFORM_V1_LOGIN_STATE_SECRET: secret,
        TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: JSON.stringify([{
          id: "wdev", label: "Staging Host", endpoint: workersDevEndpoint,
        }]),
      },
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
    })?.descriptor().presets).toEqual([{
      id: "wdev", label: "Staging Host", endpoint: workersDevEndpoint,
    }]);
  });

  test("Workspace-only Host checks the selected owner grant even for a manually entered URL", async () => {
    const preset = { id: "managed", label: "Managed", endpoint: origin, requiresWorkspaceAllowance: true as const };
    expect(parseTakoformV1PresetHosts(JSON.stringify([preset]))).toEqual([preset]);
    expect(() => parseTakoformV1PresetHosts(JSON.stringify([{ ...preset, autoConnect: true }]))).toThrow();
    const host = hostFetch();
    const options = { stateSecret: secret, credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: host.fetchImpl, now: () => nowMs };
    const direct = createTakoformV1DirectLoginService({ ...options, presets: [preset] });
    expect(direct.descriptor().presets).toEqual([preset]);
    const input = { subject: "user_1", scope: "personal" as const };
    await expect(direct.start({ ...input, presetId: preset.id })).rejects.toThrow("Workspace");
    await expect(direct.start({ ...input, endpoint: origin + "/" })).rejects.toThrow("Workspace");
    expect(host.calls).toHaveLength(0);
    const selected = { ...input, scope: "workspace" as const, workspaceId: "ws_1", presetId: preset.id };
    await expect(direct.start(selected)).rejects.toThrow("current Workspace Allowance");
    await expect(direct.start({ ...selected, presetId: undefined, endpoint: origin + "/" }, async () => false))
      .rejects.toThrow("current Workspace Allowance");
    expect(host.calls).toHaveLength(0);
    const started = await direct.start(selected, async (host) => host === origin);
    const refreshed = createTakoformV1DirectLoginService(options);
    await expect(refreshed.poll({ subject: input.subject, state: started.state }, async () => undefined))
      .rejects.toThrow("current Workspace Allowance");
    const next = await direct.start(selected, async () => true);
    const result = await direct.poll({ subject: input.subject, state: next.state }, async () => approval);
    expect(result).toMatchObject({ status: "approved", allowanceId: "alw_1",
      request: { scope: "workspace", workspaceId: "ws_1", ownerAccountId: input.subject } });
  });

  test("a changed preset stops before discovery while the original Host still works", async () => {
    const host = hostFetch();
    const direct = createTakoformV1DirectLoginService({
      stateSecret: secret, credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: [{ id: "host", label: "Host", endpoint: origin }],
      fetchImpl: host.fetchImpl, now: () => nowMs,
    });
    const input = { subject: "user_1", presetId: "host", scope: "personal" as const };
    await expect(direct.start({ ...input, endpoint: "https://other.example" })).rejects.toThrow("no longer matches");
    expect(host.calls).toHaveLength(0);
    const started = await direct.start({ ...input, endpoint: origin + "/" });
    expect(started.verificationUrl).toStartWith(origin + "/");
  });

  test("Direct Login forwards only the next 202/429 delay and keeps the Host fallback interval", async () => {
    const replies = [
      new Response(null, { status: 429, headers: { "Retry-After": "42" } }),
      new Response(null, { status: 202, headers: { "Retry-After": "7" } }),
      new Response(null, { status: 429 }),
      new Response(null, { status: 202, headers: { "Retry-After": "-5" } }),
      new Response(null, { status: 429, headers: { "Retry-After": "9".repeat(40) } }),
      json({ status: "denied" }),
    ];
    const direct = service(async (input) => {
      if (String(input).endsWith("/.well-known/takoform")) return json({ api: "takoform.com/v1", baseUrl, login: true });
      if (String(input) === baseUrl + "/login") return Response.json({
        id: "login_retry", status: "pending", pollSecret: "secret_retry", userCode: "CODE",
        verificationUrl: origin + "/verify", expiresAt: "2026-12-08T18:10:00Z", pollIntervalSeconds: 45,
      }, { status: 202, headers: { "Retry-After": "3" } });
      expect(String(input)).toBe(baseUrl + "/login/login_retry/poll");
      return replies.shift()!;
    });
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    expect(started).toMatchObject({ pollIntervalSeconds: 45, retryAfterSeconds: 3, verificationUrl: origin + "/verify" });
    let reads = 0;
    const poll = () => direct.poll({ subject: "user_1", state: started.state }, async () => {
      reads++;
      return approval;
    });
    for (const delay of [42, 7, undefined, undefined, 600]) {
      expect(await poll()).toEqual(delay === undefined ? { status: "pending" } : { status: "pending", retryAfterSeconds: delay });
    }
    expect(await poll()).toEqual({ status: "denied" });
    expect(reads).toBe(0);
  });

  test("login stores only endpoint and credential, including on a Settlement Host", async () => {
    const host = hostFetch();
    const direct = service(host.fetchImpl);
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    expect(started.state).not.toContain("poll_secret_1");
    expect(started.userCode).toBe("ABCD-1234");
    expect(started.verificationUrl).toBe(`${origin}/verify`);
    await expect(direct.poll({ subject: "other_user", state: started.state })).rejects.toThrow();
    const tampered = started.state.slice(0, -1) + (started.state.endsWith("A") ? "B" : "A");
    await expect(direct.poll({ subject: "user_1", state: tampered })).rejects.toThrow();
    const result = await direct.poll({ subject: "user_1", state: started.state });
    expect(result.status).toBe("approved");
    if (result.status !== "approved") throw new Error("Expected approval");
    expect(result.allowanceId).toBeUndefined();
    expect(result.request.values).toEqual({ TAKOFORM_ENDPOINT: origin, TAKOFORM_TOKEN: "tf_token_1" });
    expect(host.calls.map(({ url }) => url)).toEqual([
      `${origin}/.well-known/takoform`, `${baseUrl}/login`, `${baseUrl}/login/login_1/poll`,
    ]);
    await expect(direct.poll({ subject: "user_1", state: started.state })).rejects.toThrow();
  });

  test("free Core-only Host can connect without Discovery.settlement", async () => {
    const host = hostFetch({ discovery: { settlement: undefined } });
    const direct = service(host.fetchImpl);
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    const result = await direct.poll({ subject: "user_1", state: started.state });
    expect(result.status).toBe("approved");
    if (result.status !== "approved") throw new Error("Expected approval");
    expect(result.request.values?.TAKOFORM_ALLOWANCE_ID).toBeUndefined();
    expect(host.calls.some(({ url }) => url.includes("allowances"))).toBe(false);
  });

  test("resolves spending approval only after the Host issues the credential", async () => {
    const host = hostFetch();
    const direct = service(host.fetchImpl);
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    let reads = 0;
    const result = await direct.poll({ subject: "user_1", state: started.state }, async () => {
      expect(host.calls.at(-1)?.url).toBe(baseUrl + "/login/login_1/poll");
      reads++;
      return approval;
    });
    expect(reads).toBe(1);
    expect(result).toMatchObject({ status: "approved", allowanceId: "alw_1" });
  });

  test("does not use a credential if the login expires while resolving the allowance", async () => {
    const host = hostFetch();
    let clock = nowMs;
    const direct = createTakoformV1DirectLoginService({
      stateSecret: secret, credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: host.fetchImpl, now: () => clock,
    });
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    const result = await direct.poll({ subject: "user_1", state: started.state }, async () => {
      clock = Date.parse(started.expiresAt);
      return approval;
    });
    expect(result).toEqual({ status: "expired" });
    expect(host.calls.at(-1)?.url).toBe(baseUrl + "/login/login_1/poll");
  });

  test("trusted explicit approval binds the same Host, Principal, method, currency, cap and Offering", async () => {
    const host = hostFetch();
    const direct = service(host.fetchImpl);
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    const result = await direct.poll({ subject: "user_1", state: started.state, approvedAllowance: approval });
    expect(result.status).toBe("approved");
    if (result.status !== "approved") throw new Error("Expected approval");
    expect(result.request.values?.TAKOFORM_ALLOWANCE_ID).toBe("alw_1");
    expect(host.calls.some(({ method, url }) => method === "POST" && url.includes("allowances"))).toBe(false);
    expect(host.calls.map(({ url }) => url)).toContain(`${baseUrl}/me`);
    expect(host.calls.map(({ url }) => url)).toContain(`${baseUrl}/offerings/off_1/revisions/rev_1`);
  });

  test("rejects cross-organization, currency, method, cap, status, window and Offering mismatches", async () => {
    const badCases = [
      { principal: "org_other" },
      { allowance: { asset: "JPY" } },
      { allowance: { method: "https://other.example/method" } },
      { allowance: { maxAmount: "11.00" } },
      { allowance: { status: "exhausted" } },
      { allowance: { availableAmount: "0" } },
      { allowance: { windowSeconds: 100, windowExpiresAt: "2026-12-08T17:59:59Z" } },
      { allowance: { windowSeconds: 100, windowExpiresAt: "invalid" } },
      { offering: { acceptedMethods: [] } },
      { offering: { pricing: "free" } },
      { discovery: { settlement: undefined } },
    ];
    for (const bad of badCases) {
      const host = hostFetch(bad);
      await expect(verifyApprovedTakoformV1Allowance({
        endpoint: origin, baseUrl, token: "tf_token_1", approval, nowMs, fetchImpl: host.fetchImpl,
      })).rejects.toThrow();
      expect(host.calls.every(({ method }) => method === "GET")).toBe(true);
    }
    const host = hostFetch();
    await expect(verifyApprovedTakoformV1Allowance({
      endpoint: origin, baseUrl, token: "tf_token_1",
      approval: { ...approval, hostOrigin: "https://other.example" }, nowMs, fetchImpl: host.fetchImpl,
    })).rejects.toThrow();
    expect(host.calls).toHaveLength(0);
  });
});

const HOST_ORIGIN = origin;
const TEST_SECRET = secret;
const jsonResponse = json;
const baseDiscovery = () => ({ api: "takoform.com/v1", baseUrl, login: true });

describe("Direct Login route and origin safeguards", () => {
  test("rejects redirects, cross-origin baseUrl, and cross-origin verificationUrl", async () => {
    const scenarios: { name: string; fetchMock: typeof fetch }[] = [
      {
        name: "302 redirect on discovery",
        fetchMock: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://127.0.0.1/.well-known/takoform" },
          }),
      },
      {
        name: "cross-origin baseUrl in discovery",
        fetchMock: async () =>
          jsonResponse({
            api: "takoform.com/v1",
            baseUrl: "https://evil.example/v1",
            login: true,
          }),
      },
      {
        name: "cross-origin verificationUrl in login start",
        fetchMock: async (input) => {
          const url = String(input);
          if (url.endsWith("/.well-known/takoform")) {
            return jsonResponse({
              api: "takoform.com/v1",
              baseUrl: `${HOST_ORIGIN}/v1`,
              login: true,
            });
          }
          return jsonResponse({
            status: "pending",
            id: "login_evil",
            pollSecret: "secret",
            userCode: "EVIL-0001",
            verificationUrl: "https://phishing.example/verify",
            expiresAt: "2026-12-08T18:10:00.000Z",
          });
        },
      },
    ];

    for (const scenario of scenarios) {
      const service = createTakoformV1DirectLoginService({
        stateSecret: TEST_SECRET,
        credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
        fetchImpl: scenario.fetchMock,
        now: () => Date.parse("2026-12-08T18:00:00.000Z"),
      });
      await expect(
        service.start({
          subject: "tsub_alice",
          endpoint: HOST_ORIGIN,
          scope: "personal",
        }),
        scenario.name,
      ).rejects.toThrow();
    }
  });

  test("control routes expose descriptor and complete end-to-end connection creation with Cache-Control: no-store", async () => {
    let pendingResponse: Response | undefined;
    const otherOrigin = "https://self-host.example";
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${otherOrigin}/.well-known/takoform`) return jsonResponse({
        api: "takoform.com/v1", baseUrl: `${otherOrigin}/v1`, login: true,
      });
      if (url === `${otherOrigin}/v1/login`) return jsonResponse({
        status: "pending", id: "login_other", pollSecret: "other_secret",
        userCode: "OTHR-1111", verificationUrl: `${otherOrigin}/verify`,
        expiresAt: "2026-12-08T18:10:00Z",
      });
      if (url === `${otherOrigin}/v1/login/login_other/poll`) return jsonResponse({
        status: "approved", credential: { scheme: "Bearer", token: "tf_other_token" },
      });
      if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
        return jsonResponse({
          api: "takoform.com/v1",
          baseUrl: `${HOST_ORIGIN}/v1`,
          name: "Example Free Host",
          login: true,
          settlement: { paymentMethods: [{ method: approval.method, asset: "USD", billingModel: "postpaid" }] },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
        return jsonResponse({
          status: "pending",
          id: "login_route_1",
          pollSecret: "route_secret_1",
          userCode: "ROUT-1111",
          verificationUrl: `${HOST_ORIGIN}/verify`,
          expiresAt: "2026-12-08T18:10:00.000Z",
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login/login_route_1/poll` && method === "POST") {
        if (pendingResponse) return pendingResponse;
        return jsonResponse({
          status: "approved",
          credential: { scheme: "Bearer", token: "tf_tok_route_1" },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/me`) return jsonResponse({ principal: "org_1", label: null });
      if (url === `${HOST_ORIGIN}/v1/allowances/alw_1`) return jsonResponse({
        id: "alw_1", status: "active", method: approval.method, asset: "USD",
        maxAmount: "10.00", availableAmount: "8.00", windowSeconds: null, stoppedAt: null,
      });
      if (url === `${HOST_ORIGIN}/v1/offerings/off_1/revisions/rev_1`) return jsonResponse({
        id: "off_1", revision: "rev_1", pricing: "metered", asset: "USD",
        acceptedMethods: [approval.method],
      });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const directLogin = createTakoformV1DirectLoginServiceFromEnv({
      env: {
        [TAKOFORM_V1_LOGIN_STATE_SECRET_ENV]: TEST_SECRET,
        [TAKOFORM_V1_PRESET_HOSTS_ENV]: JSON.stringify([
          {
            id: "free-host",
            label: "Example Host",
            labels: { ja: "Example Host（日本語）" },
            endpoint: HOST_ORIGIN,
          },
        ]),
      },
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: fetchMock,
      now: () => nowMs,
    });
    expect(directLogin).toBeDefined();

    const controlStore = new InMemoryOpenTofuControlStore();
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
      },
      opentofuControlStore: controlStore,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      takoformV1DirectLogin: directLogin,
    });
    const ws = await coreService.operations.workspaces.createWorkspace({
      handle: "alice",
      displayName: "Alice",
      type: "personal",
      ownerUserId: "tsub_alice",
      accountId: "tsub_alice",
    });

    const accountsStore = new InMemoryAccountsStore();
    await accountsStore.saveAccount({
      subject: "tsub_alice",
      primaryEmail: "alice@example.test",
      emailVerified: true,
      displayName: "Alice",
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const operations: ControlPlaneOperations = coreService.operations;

    const call = (path: string, method: string, body?: unknown,
      resolveApproved?: (request: Request, session: { subject: string }, workspaceId: string, endpoint: string) => Promise<TakoformV1ApprovedAllowance | undefined>) =>
      handleAuthenticatedControlRoute({
        request: new Request(`https://app.takosumi.test${path}`, {
          method,
          headers:
            body !== undefined
              ? { "content-type": "application/json" }
              : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        url: new URL(`https://app.takosumi.test${path}`),
        requestId: "req_test_1",
        store: accountsStore,
        operations,
        ...(resolveApproved ? { resolveTakoformV1ApprovedAllowance: resolveApproved } : {}),
        subject: "tsub_alice",
        credential: "session",
      });

    // 1. GET /api/v1/credential-recipes exposes takoformV1DirectLogin descriptor
    const recipesRes = await call("/api/v1/credential-recipes", "GET");
    expect(recipesRes?.status).toBe(200);
    const recipesJson = (await recipesRes!.json()) as {
      takoformV1DirectLogin?: { enabled: boolean; presets: readonly { id: string }[] };
    };
    expect(recipesJson.takoformV1DirectLogin?.enabled).toBe(true);
    expect(recipesJson.takoformV1DirectLogin?.presets).toHaveLength(1);
    expect(recipesJson.takoformV1DirectLogin?.presets[0]?.id).toBe("free-host");

    // 2. POST /api/v1/connections/takoform-v1/login/start (personal connection — workspace-free!)
    const startRes = await call(
      "/api/v1/connections/takoform-v1/login/start",
      "POST",
      { presetId: "free-host", approvedAllowance: approval },
    );
    expect(startRes?.status).toBe(200);
    expect(startRes?.headers.get("cache-control")).toBe("no-store");
    const startJson = (await startRes!.json()) as {
      state: string;
      userCode: string;
      verificationUrl: string;
    };
    expect(startJson.userCode).toBe("ROUT-1111");
    expect(startJson.verificationUrl).toBe(`${HOST_ORIGIN}/verify`);

    // 3. POST /api/v1/connections/takoform-v1/login/poll creates & tests connection
    const pollRes = await call(
      "/api/v1/connections/takoform-v1/login/poll",
      "POST",
      { state: startJson.state, approvedAllowance: approval },
    );
    expect(pollRes?.status).toBe(200);
    expect(pollRes?.headers.get("cache-control")).toBe("no-store");
    const pollJson = (await pollRes!.json()) as {
      status: string;
      connection?: { id: string; provider: string; status: string };
    };
    expect(pollJson.status).toBe("approved");
    expect(pollJson.connection?.id).toBeTruthy();
    expect(pollJson.connection).toMatchObject({
      scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } },
    });
    expect(pollJson.connection?.provider).toBe(
      "registry.opentofu.org/takos-inc/edge",
    );
    // Secret value must NEVER leak back in the connection response.
    expect(JSON.stringify(pollJson)).not.toContain("tf_tok_route_1");

    // 4. [P1-6] Replay of an already-completed state is rejected with 409
    //    both on the same isolate AND on a fresh/cold Direct Login service
    //    instance backed by the same durable AccountsStore.
    const sameIsolateReplay = await call(
      "/api/v1/connections/takoform-v1/login/poll",
      "POST",
      { state: startJson.state },
    );
    expect(sameIsolateReplay?.status).toBe(409);

    const coldDirectLogin = createTakoformV1DirectLoginServiceFromEnv({
      env: {
        [TAKOFORM_V1_LOGIN_STATE_SECRET_ENV]: TEST_SECRET,
        [TAKOFORM_V1_PRESET_HOSTS_ENV]: JSON.stringify([
          {
            id: "free-host",
            label: "Example Free Host",
            endpoint: HOST_ORIGIN,
          },
        ]),
      },
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: fetchMock,
      now: () => nowMs,
    });
    const coldReplay = await handleAuthenticatedControlRoute({
      request: new Request(
        "https://app.takosumi.test/api/v1/connections/takoform-v1/login/poll",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: startJson.state }),
        },
      ),
      url: new URL(
        "https://app.takosumi.test/api/v1/connections/takoform-v1/login/poll",
      ),
      requestId: "req_test_replay",
      store: accountsStore,
      operations: { ...operations, takoformV1DirectLogin: coldDirectLogin },
      subject: "tsub_alice",
      credential: "session",
    });
    expect(coldReplay?.status).toBe(409);

    // The original authenticated route may inject a current server-side
    // approval for a selected Workspace. The browser body never supplies it.
    const workspaceStart = await call("/api/v1/connections/takoform-v1/login/start", "POST",
      { presetId: "free-host", workspaceId: ws.id });
    expect(workspaceStart?.status).toBe(200);
    const workspaceState = (await workspaceStart!.json() as { state: string }).state;
    let resolverCalls = 0;
    for (const status of [202, 429]) {
      pendingResponse = new Response(null, { status, headers: { "Retry-After": "5" } });
      const pending = await call("/api/v1/connections/takoform-v1/login/poll", "POST",
        { state: workspaceState }, async () => { resolverCalls++; return approval; });
      expect(await pending!.json()).toEqual({ status: "pending", retryAfterSeconds: 5 });
      expect(resolverCalls).toBe(0);
    }
    pendingResponse = undefined;
    const workspacePoll = await call("/api/v1/connections/takoform-v1/login/poll", "POST",
      { state: workspaceState }, async (_request, session, selectedWorkspaceId) => {
        resolverCalls += 1;
        expect(session.subject).toBe("tsub_alice");
        expect(selectedWorkspaceId).toBe(ws.id);
        return approval;
      });
    expect(workspacePoll?.status).toBe(200);
    expect((await workspacePoll!.json() as { allowanceId?: string }).allowanceId).toBe("alw_1");
    expect(resolverCalls).toBe(2);

    const changedStart = await call("/api/v1/connections/takoform-v1/login/start", "POST",
      { presetId: "free-host", workspaceId: ws.id });
    const changedState = (await changedStart!.json() as { state: string }).state;
    let changedReads = 0;
    const changedPoll = await call("/api/v1/connections/takoform-v1/login/poll", "POST",
      { state: changedState }, async () => {
        changedReads += 1;
        return changedReads === 1 ? approval : { ...approval, maximumAmount: "5.00" };
      });
    expect(changedPoll?.status).toBe(409);
    expect(changedReads).toBe(2);
    expect((await operations.listConnections(ws.id)).connections).toHaveLength(1);

    // A grant for the operator Host must never block or bind an unrelated
    // self-hosted endpoint chosen through ordinary Direct Login.
    const otherStart = await call("/api/v1/connections/takoform-v1/login/start", "POST",
      { endpoint: otherOrigin, workspaceId: ws.id });
    const otherState = (await otherStart!.json() as { state: string }).state;
    const otherPoll = await call("/api/v1/connections/takoform-v1/login/poll", "POST",
      { state: otherState }, async (_request, _session, _workspaceId, endpoint) => {
        expect(endpoint).toBe(otherOrigin);
        return approval;
      });
    expect(otherPoll?.status).toBe(200);
    expect((await otherPoll!.json() as { allowanceId?: string }).allowanceId).toBeUndefined();

    const unavailableStart = await call("/api/v1/connections/takoform-v1/login/start", "POST",
      { endpoint: otherOrigin, workspaceId: ws.id });
    const unavailableState = (await unavailableStart!.json() as { state: string }).state;
    const unavailablePoll = await call("/api/v1/connections/takoform-v1/login/poll", "POST",
      { state: unavailableState }, async () => { throw new Error("Hosted read unavailable"); });
    expect(unavailablePoll?.status).toBe(200);
    expect((await unavailablePoll!.json() as { allowanceId?: string }).allowanceId).toBeUndefined();

    const manual = {
      provider: "registry.opentofu.org/takos-inc/edge",
      credentialRecipe: { id: "takoform-v1", authMode: "token", secretPartition: "provider-credentials" },
      values: { TAKOFORM_ENDPOINT: HOST_ORIGIN + "/", TAKOFORM_TOKEN: "tf_manual_fixture" },
    };
    for (const scopeHints of [
      { providerSettings: { endpoint: otherOrigin } },
      { providerSettings: { endpoint: HOST_ORIGIN }, providerConfig: { endpoint: otherOrigin } },
    ]) {
      const mismatch = await call("/api/v1/connections", "POST", { ...manual, scopeHints });
      expect(mismatch?.status).toBe(400);
      expect(await mismatch!.text()).not.toContain("tf_manual_fixture");
    }
    const saved = await call("/api/v1/connections", "POST", {
      ...manual, scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } },
    });
    expect(saved?.status).toBe(201);
    const savedBody = await saved!.json();
    expect(savedBody).toMatchObject({ connection: { scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } } } });
    expect(JSON.stringify(savedBody)).not.toContain("tf_manual_fixture");
  });

  test("[P1-6] poll rejects unauthorized workspace/scope and connection quota BEFORE calling remote Host", async () => {
    let remotePollCalls = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
        return jsonResponse(baseDiscovery());
      }
      if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
        return jsonResponse({
          id: "login_preflight_1",
          status: "pending",
          pollSecret: "poll_preflight_1",
          userCode: "PREF-0001",
          verificationUrl: `${HOST_ORIGIN}/verify`,
          expiresAt: "2026-12-08T18:10:00.000Z",
        });
      }
      if (url.includes("/poll")) {
        remotePollCalls += 1;
        return jsonResponse({
          status: "approved",
          credential: { scheme: "Bearer", token: "tf_tok_should_not_fetch" },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };
    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const directLogin = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: fetchMock,
      now: () => nowMs,
    });
    const controlStore = new InMemoryOpenTofuControlStore();
    const coreService = await createTakosumiService({
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      runtimeConfig: { environment: "test" },
      runtimeEnv: {
        TAKOSUMI_DEPLOY_CONTROL_TOKEN: "test-control-token",
        TAKOSUMI_SECRET_STORE_KEY: TEST_SECRET,
        TAKOSUMI_FREE_MAX_CONNECTIONS: "1",
      },
      opentofuControlStore: controlStore,
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: TEST_SECRET,
      }),
      takoformV1DirectLogin: directLogin,
    });
    const ws = await coreService.operations.workspaces.createWorkspace({
      handle: "alice-preflight",
      displayName: "Alice",
      type: "personal",
      ownerUserId: "tsub_alice",
      accountId: "tsub_alice",
    });
    const accountsStore = new InMemoryAccountsStore();

    // Start succeeds while under connection quota (0 / 1).
    const started = await directLogin.start({
      subject: "tsub_alice",
      scope: "personal",
      endpoint: HOST_ORIGIN,
    });

    // A workspace-scoped credential cannot complete a personal Direct Login —
    // must be rejected BEFORE calling remote /poll.
    const scopedCredRes = await handleAuthenticatedControlRoute({
      request: new Request(
        "https://app.takosumi.test/api/v1/connections/takoform-v1/login/poll",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: started.state }),
        },
      ),
      url: new URL(
        "https://app.takosumi.test/api/v1/connections/takoform-v1/login/poll",
      ),
      requestId: "req_scoped_cred",
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_alice",
      workspaceId: ws.id,
      credential: "token",
    });
    expect(scopedCredRes?.status).toBe(403);
    expect(remotePollCalls).toBe(0);

    // Fill connection quota (1 / 1) via a regular connection.
    await coreService.operations.createConnection(
      {
        scope: "personal",
        ownerAccountId: "tsub_alice",
        provider: "registry.opentofu.org/takos-inc/edge",
        credentialRecipe: {
          id: "takoform-v1",
          authMode: "token",
          secretPartition: "takoform_v1",
        },
        displayName: "Existing",
        values: {
          TAKOFORM_ENDPOINT: HOST_ORIGIN,
          TAKOFORM_TOKEN: "tf_existing",
        },
      },
      undefined,
      "tsub_alice",
    );

    // Poll must now fail with 429 BEFORE calling remote /poll.
    const quotaRes = await handleAuthenticatedControlRoute({
      request: new Request(
        "https://app.takosumi.test/api/v1/connections/takoform-v1/login/poll",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: started.state }),
        },
      ),
      url: new URL(
        "https://app.takosumi.test/api/v1/connections/takoform-v1/login/poll",
      ),
      requestId: "req_over_quota",
      store: accountsStore,
      operations: coreService.operations,
      subject: "tsub_alice",
      credential: "session",
    });
    expect(quotaRes?.status).toBe(429);
    expect(remotePollCalls).toBe(0);
  });

});

describe("Presets and login statuses", () => {
  test("parseTakoformV1PresetHosts validates autoConnect & federatedAudience and hides them from public descriptor()", () => {
    expect(() =>
      parseTakoformV1PresetHosts(
        JSON.stringify([
          {
            id: "bad-autoconnect",
            label: "Bad Auto",
            endpoint: "https://good.example",
            autoConnect: "true",
          },
        ]),
      ),
    ).toThrow(/autoConnect must be a boolean/u);

    for (const badAudience of [
      "http://plain.example",
      "https://localhost",
      "https://127.0.0.1",
      "https://user:pass@aud.example",
      "https://aud.example/#frag",
      123,
    ]) {
      expect(() =>
        parseTakoformV1PresetHosts(
          JSON.stringify([
            {
              id: "bad-aud",
              label: "Bad Aud",
              endpoint: "https://good.example",
              autoConnect: true,
              federatedAudience: badAudience,
            },
          ]),
        ),
      ).toThrow();
    }

    const parsed = parseTakoformV1PresetHosts(
      JSON.stringify([
        {
          id: "auto-host",
          label: "Auto Host",
          endpoint: "https://auto.host.example/",
          autoConnect: true,
          federatedAudience: "https://aud.host.example/",
        },
        {
          id: "manual-host",
          label: "Manual Host",
          endpoint: "https://manual.host.example",
          autoConnect: false,
        },
      ]),
    );
    expect(parsed).toEqual([
      {
        id: "auto-host",
        label: "Auto Host",
        endpoint: "https://auto.host.example",
        autoConnect: true,
        federatedAudience: "https://aud.host.example",
      },
      {
        id: "manual-host",
        label: "Manual Host",
        endpoint: "https://manual.host.example",
        autoConnect: false,
      },
    ]);

    const service = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: parsed,
    });
    expect(service.autoConnectPresets?.()).toEqual([
      {
        id: "auto-host",
        label: "Auto Host",
        endpoint: "https://auto.host.example",
        autoConnect: true,
        federatedAudience: "https://aud.host.example",
      },
    ]);
    // Public browser descriptor must never expose server-only autoConnect / federatedAudience settings.
    for (const preset of service.descriptor().presets) {
      expect("autoConnect" in preset).toBe(false);
      expect("federatedAudience" in preset).toBe(false);
    }
  });  test("handles pending, denied and expired poll statuses before accepting a credential", async () => {
    let pollStatus: "pending" | "denied" | "expired" | "approved" = "pending";
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
        return jsonResponse({
          api: "takoform.com/v1",
          baseUrl: `${HOST_ORIGIN}/v1`,
          login: true,
          settlement: {
            paymentMethods: [
              {
                method: "prepaid_credit",
                asset: "USD",
                billingModel: "prepaid",
                autonomous: true,
                supportsStanding: true,
              },
            ],
          },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
        return jsonResponse({
          status: "pending",
          id: "login_multi",
          pollSecret: "poll_secret_multi",
          userCode: "CODE-9999",
          verificationUrl: `${HOST_ORIGIN}/verify`,
          expiresAt: "2026-12-08T18:10:00.000Z",
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login/login_multi/poll` && method === "POST") {
        if (pollStatus === "approved") {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_tok_free_only" },
          });
        }
        return jsonResponse({ status: pollStatus });
      }
      if (url.includes("/allowances")) {
        return jsonResponse({ error: "temporary_outage" }, 503);
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const service = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    const start1 = await service.start({
      subject: "tsub_alice",
      endpoint: HOST_ORIGIN,
      scope: "personal",
    });
    expect(await service.poll({ subject: "tsub_alice", state: start1.state })).toEqual({
      status: "pending",
    });
    pollStatus = "denied";
    expect(await service.poll({ subject: "tsub_alice", state: start1.state })).toEqual({
      status: "denied",
    });

    const start2 = await service.start({
      subject: "tsub_alice",
      endpoint: HOST_ORIGIN,
      scope: "personal",
    });
    pollStatus = "expired";
    expect(await service.poll({ subject: "tsub_alice", state: start2.state })).toEqual({
      status: "expired",
    });

    const start3 = await service.start({
      subject: "tsub_alice",
      endpoint: HOST_ORIGIN,
      scope: "personal",
    });
    pollStatus = "approved";
    const approved = await service.poll({ subject: "tsub_alice", state: start3.state });
    expect(approved.status).toBe("approved");
    if (approved.status !== "approved") throw new Error("expected approved");
    // Connection still succeeds without TAKOFORM_ALLOWANCE_ID so free Offerings work.
    expect(approved.allowanceId).toBeUndefined();
    expect(approved.request.values).toEqual({
      TAKOFORM_ENDPOINT: HOST_ORIGIN,
      TAKOFORM_TOKEN: "tf_tok_free_only",
    });
  });

});

describe("Direct Login hostile Host responses", () => {
  test("rejects dotless endpoints, login ID traversal and opaque redirects", async () => {
    for (const bad of ["https://intranet", "https://metadata", "https://redis"]) {
      expect(() => validateTakoformV1Origin(bad)).toThrow();
    }
    const traversal = service(async (input) => {
      if (String(input).endsWith("/.well-known/takoform")) return json(baseDiscovery());
      return json({ id: "..", status: "pending", pollSecret: "secret_1",
        userCode: "TRAV-0001", verificationUrl: `${origin}/verify`,
        expiresAt: "2026-12-08T18:10:00Z" });
    });
    await expect(traversal.start({ subject: "user_1", endpoint: origin, scope: "personal" })).rejects.toThrow();
    const opaque = service(async () => ({
      ok: false, status: 0, type: "opaqueredirect", body: null, text: async () => "",
    }) as unknown as Response);
    await expect(opaque.start({ subject: "user_1", endpoint: origin, scope: "personal" })).rejects.toThrow(/redirect/iu);
  });

  test("a Host-owned verification URL retains its query and fragment without adding the displayed code", async () => {
    const start = (verificationUrl: string) => service(async (input) =>
      String(input).endsWith("/.well-known/takoform") ? json(baseDiscovery()) : json({
        id: "login_2", status: "pending", pollSecret: "secret_2", userCode: "ABCD-9999",
        verificationUrl, expiresAt: "2026-12-08T18:10:00Z",
      })).start({ subject: "user_1", endpoint: origin, scope: "personal" });
    const link = origin + "/verify?name=a%20b&opaque=one%2Ftwo#step";
    expect((await start(link)).verificationUrl).toBe(link);
    for (const invalid of ["/a/../verify", "/%2E/verify", "/.%2e/verify", "/verify\n", "/verify?" + "a".repeat(2048)]) {
      await expect(start(origin + invalid)).rejects.toThrow(/verificationUrl/u);
    }
  });

  test("preserves an existing verification userCode and rejects a missing Bearer credential", async () => {
    const direct = service(async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/takoform")) return json(baseDiscovery());
      if (url.endsWith("/login")) return json({ id: "login_2", status: "pending",
        pollSecret: "secret_2", userCode: "ABCD-9999",
        verificationUrl: `${origin}/verify?userCode=original`,
        expiresAt: "2026-12-08T18:10:00Z" });
      return json({ status: "approved", credential: { scheme: "Bearer", token: "" } });
    });
    const started = await direct.start({ subject: "user_1", endpoint: origin, scope: "personal" });
    expect(started.verificationUrl).toBe(`${origin}/verify?userCode=original`);
    await expect(direct.poll({ subject: "user_1", state: started.state })).rejects.toThrow(/Bearer/iu);
  });
});
