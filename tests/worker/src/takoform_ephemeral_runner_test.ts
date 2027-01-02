import { describe, expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract/connections";
import { OpenTofuControllerError } from "../../../core/domains/deploy-control/errors.ts";
import {
  createOpenTofuRunnerRelayClass,
  LocalContainerRuntime,
  type ContainerHostContext,
} from "../../../worker/src/connection_run_relay.ts";
import {
  configuredTakoformRunnerHost,
  createTakoformEphemeralRunnerManager,
  REMOTE_RUNNER_AUTH_HEADER,
  REMOTE_RUNNER_URL_HEADER,
  takoformRunnerRequired,
} from "../../../worker/src/takoform_ephemeral_runner.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";

const PINNED_IMAGE =
  "ghcr.io/takos-inc/takosumi-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const HOST_ORIGIN = "https://api.takoserver.com";
const BASE_URL = `${HOST_ORIGIN}/takoform/v1`;
const CONTAINER_FORM = "https://edge.forms.takoform.com/forms/Container/2.0.0/";
const RUNNER_PUBLIC_URL = "https://runner-ephemeral.example.com";

function takoformConnection(overrides: Partial<ProviderConnection> = {}): ProviderConnection {
  return {
    id: "conn_takoform_1",
    workspaceId: "ws_1",
    displayName: "Takoserver",
    provider: "takoform",
    scope: "workspace",
    status: "verified",
    materialization: "env",
    envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"],
    credentialRecipe: { id: "takoform-v1", version: 1 },
    providerSource: "registry.opentofu.org/takos-inc/edge",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  } as ProviderConnection;
}

const available = () => Response.json({ items: [{ id: "off_container", revision: "v1", form: CONTAINER_FORM }] });
const OFFERINGS_URL = `${BASE_URL}/offerings?form=${encodeURIComponent(CONTAINER_FORM)}`;

function makeManager(options: {
  connections?: readonly ProviderConnection[];
  ownedConnections?: readonly ProviderConnection[];
  ownedPages?: readonly (readonly ProviderConnection[])[];
  workspaceOwnerUserId?: string;
  mintEnv?: Readonly<Record<string, string>>;
  fetchImpl: typeof fetch;
  runnerPresets?: string;
  onMint?: (connectionIds: readonly string[] | undefined) => void;
  onListOwned?: (accountId: string) => void;
  authorizeSourceSync?: (runId: string, workspaceId: string, leaseToken?: string) => Promise<string | undefined>;
  authorizeCompatibilityCheck?: (runId: string, workspaceId: string, leaseToken?: string) => Promise<string | undefined>;
  authorizeCapsuleRun?: (capsuleId: string, workspaceId: string) => Promise<string | undefined>;
}) {
  return createTakoformEphemeralRunnerManager({
    env: {
      TAKOSUMI_ENVIRONMENT: "production",
      TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN: "https://account.takoserver.com",
      TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
      TAKOSUMI_TAKOFORM_RUNNER_IMAGE: PINNED_IMAGE,
      TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: options.runnerPresets,
    },
    store: {
      listConnections: async () => options.connections ?? [takoformConnection()],
      getCapsule: async () => undefined,
      getWorkspace: async (id) =>
        options.workspaceOwnerUserId
          ? ({ id, ownerUserId: options.workspaceOwnerUserId } as never)
          : undefined,
    },
    accountResourceReader: {
      listConnections: async (accountId, page) => {
        options.onListOwned?.(accountId);
        if (options.ownedPages) {
          const index = Number(page.cursor ?? "0");
          return { items: options.ownedPages[index] ?? [],
            ...(index + 1 < options.ownedPages.length ? { nextCursor: String(index + 1) } : {}) };
        }
        return {
        items: options.ownedConnections ?? [],
        hasMore: false,
        };
      },
    },
    vault: {
      mint: async (_workspaceId, _providers, selection) => {
        options.onMint?.(selection?.connectionIds);
        return {
        env: options.mintEnv ?? {
          TAKOFORM_ENDPOINT: HOST_ORIGIN,
          TAKOFORM_TOKEN: "host-token-fixture",
        },
        };
      },
    },
    authorizeSourceSync: options.authorizeSourceSync ?? (async () => "acct_owner_1"),
    authorizeCompatibilityCheck: options.authorizeCompatibilityCheck ?? (async () => "acct_owner_1"),
    authorizeCapsuleRun: options.authorizeCapsuleRun ?? (async () => "acct_owner_1"),
    fetchImpl: options.fetchImpl,
    pollIntervalMs: 10,
    sleep: async () => {},
  });
}

function makeMemoryCtx(): ContainerHostContext {
  const data = new Map<string, unknown>();
  const storage = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      return data.get(key) as T | undefined;
    },
    async put<T = unknown>(key: string, value: T): Promise<void> {
      data.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return data.delete(key);
    },
    async list<T = unknown>(): Promise<Map<string, T>> {
      return new Map(data as Map<string, T>);
    },
    async transaction<T>(cb: (tx: typeof storage) => Promise<T>): Promise<T> {
      return await cb(storage);
    },
    async getAlarm(): Promise<number | null> {
      return null;
    },
    async setAlarm(): Promise<void> {},
    async sync(): Promise<void> {},
  };
  return { storage };
}

describe("takoformRunnerRequired", () => {
  test("returns true only when mode is required", () => {
    expect(takoformRunnerRequired({ TAKOSUMI_TAKOFORM_RUNNER_MODE: "required" })).toBe(true);
    expect(takoformRunnerRequired({ TAKOSUMI_TAKOFORM_RUNNER_MODE: "optional" })).toBe(false);
    expect(takoformRunnerRequired({})).toBe(false);
  });
});

test("only the required-mode server preset supplies the default Host label", () => {
  const preset = JSON.stringify([{ id: "host-current", label: "Takoserver staging",
    endpoint: HOST_ORIGIN, autoConnect: true }]);
  expect(configuredTakoformRunnerHost({ TAKOSUMI_ENVIRONMENT: "staging",
    TAKOSUMI_TAKOFORM_RUNNER_MODE: "required", TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: preset }))
    .toMatchObject({ id: "host-current", label: "Takoserver staging", endpoint: HOST_ORIGIN });
  expect(configuredTakoformRunnerHost({ TAKOSUMI_TAKOFORM_RUNNER_MODE: "optional",
    TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: preset })).toBeUndefined();
  expect(configuredTakoformRunnerHost({ TAKOSUMI_TAKOFORM_RUNNER_MODE: "required" })).toBeUndefined();
  expect(() => configuredTakoformRunnerHost({ TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: JSON.stringify([
      { id: "a", label: "A", endpoint: "https://a.example", autoConnect: true },
      { id: "b", label: "B", endpoint: "https://b.example", autoConnect: true },
    ]) })).toThrow(/one autoConnect Host/u);
});

describe("createTakoformEphemeralRunnerManager", () => {
  test("an unselected Capsule cannot start a paid Host task", async () => {
    let minted = false;
    let fetched = false;
    const manager = makeManager({
      authorizeCapsuleRun: async () => undefined,
      onMint: () => { minted = true; },
      fetchImpl: (async () => { fetched = true; return Response.json({}); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1",
      runId: "run_unselected_capsule", action: "plan" }))
      .rejects.toMatchObject({ details: { reason: "runner_profile_unavailable" } });
    expect(minted).toBe(false);
    expect(fetched).toBe(false);
  });

  test("refuses source sync without a saved execution authorization before credential mint or billing", async () => {
    let minted = false;
    let fetched = false;
    const manager = makeManager({
      authorizeSourceSync: async () => undefined,
      onMint: () => { minted = true; },
      fetchImpl: (async () => { fetched = true; return Response.json({}); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "run_unselected", action: "source_sync" }))
      .rejects.toMatchObject({ details: { reason: "runner_profile_unavailable" } });
    expect(minted).toBe(false);
    expect(fetched).toBe(false);
  });

  test("a lost compatibility lease never mints a Host credential or starts billing", async () => {
    let minted = false;
    let fetched = false;
    const manager = makeManager({
      authorizeCompatibilityCheck: async (runId, workspaceId, token) => {
        expect([runId, workspaceId, token]).toEqual(["ccr_lostlease", "ws_1", "lost_lease_token_0123456789"]);
        return undefined;
      },
      onMint: () => { minted = true; },
      fetchImpl: (async () => { fetched = true; return Response.json({}); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "ccr_lostlease",
      runLease: { runId: "ccr_lostlease", leaseToken: "lost_lease_token_0123456789" },
      action: "compatibility_check" })).rejects.toMatchObject({ details: { reason: "runner_profile_unavailable" } });
    expect(minted).toBe(false);
    expect(fetched).toBe(false);
  });

  test("selects only the configured Host, never a legacy connection to another origin", async () => {
    let chosen: readonly string[] | undefined;
    const manager = makeManager({
      runnerPresets: JSON.stringify([{ id: "host-current", label: "Takoserver", endpoint: HOST_ORIGIN, autoConnect: true }]),
      connections: [
        takoformConnection({ id: "old", scopeHints: { providerSettings: { endpoint: "https://old.example.test" } } }),
        takoformConnection({ id: "current", scopeHints: { providerSettings: { endpoint: HOST_ORIGIN, presetId: "host-current" } } }),
      ],
      onMint: (ids) => { chosen = ids; },
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input) === `${HOST_ORIGIN}/.well-known/takoform`) return Response.json({ baseUrl: BASE_URL });
        if (String(input) === OFFERINGS_URL) return available();
        if (String(input) === `${BASE_URL}/billing/status`) return Response.json({ paymentMethodReady: false, allowanceReady: false });
        throw new Error(`unexpected request ${String(input)}`);
      }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "run_current", action: "source_sync" }))
      .rejects.toMatchObject({ details: { reason: "runner_payment_method_required" } });
    expect(chosen).toEqual(["current"]);
  });

  test("refuses ambiguous or mismatched Host credentials before billing traffic", async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return Response.json({}); }) as typeof fetch;
    const runnerPresets = JSON.stringify([{ id: "host-current", label: "Takoserver", endpoint: HOST_ORIGIN, autoConnect: true }]);
    const ambiguous = makeManager({
      runnerPresets,
      connections: [
        takoformConnection({ id: "a", scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } } }),
        takoformConnection({ id: "b", scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } } }),
      ],
      fetchImpl,
    });
    await expect(ambiguous.provisionForWorkspace({ workspaceId: "ws_1", runId: "run_ambiguous", action: "source_sync" }))
      .rejects.toMatchObject({ details: { reason: "runner_connection_ambiguous" } });
    const mismatched = makeManager({
      runnerPresets,
      connections: [takoformConnection({ scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } } })],
      mintEnv: { TAKOFORM_ENDPOINT: "https://old.example.test", TAKOFORM_TOKEN: "old-token" },
      fetchImpl,
    });
    await expect(mismatched.provisionForWorkspace({ workspaceId: "ws_1", runId: "run_mismatched", action: "source_sync" }))
      .rejects.toMatchObject({ details: { reason: "runner_connection_host_mismatch" } });
    expect(calls).toBe(0);
  });

  test("an expired verified credential is unavailable before mint or Host traffic", async () => {
    let minted = false;
    let fetched = false;
    const manager = makeManager({
      connections: [takoformConnection({ expiresAt: "2020-01-01T00:00:00.000Z" })],
      onMint: () => { minted = true; },
      fetchImpl: (async () => { fetched = true; return Response.json({}); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1", runId: "run_expired", action: "plan" }))
      .rejects.toMatchObject({ details: { reason: "runner_connection_expired" },
        message: "The execution Host connection has expired. Reconnect it before running." });
    expect(minted).toBe(false);
    expect(fetched).toBe(false);
  });
  test("pending Host credentials fail before mint and give a reconnect reason", async () => {
    let minted = false;
    const manager = makeManager({
      connections: [takoformConnection({ status: "pending" })],
      onMint: () => { minted = true; },
      fetchImpl: (async () => { throw new Error("Host traffic must not start"); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1",
      runId: "run_pending", action: "plan" })).rejects.toMatchObject({
      details: { reason: "runner_connection_unverified" },
      message: "The execution Host connection is not verified. Reconnect and verify it before running.",
    });
    expect(minted).toBe(false);
  });

  test("a saved preset bound to a different Host never hides the destination mismatch", async () => {
    let minted = false;
    const manager = makeManager({
      runnerPresets: JSON.stringify([{ id: "host-current", label: "Takoserver staging",
        endpoint: HOST_ORIGIN, autoConnect: true }]),
      connections: [takoformConnection({ scopeHints: { providerSettings: {
        presetId: "host-current", endpoint: "https://old.example.test" } } })],
      onMint: () => { minted = true; },
      fetchImpl: (async () => { throw new Error("Host traffic must not start"); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1",
      runId: "run_other_host", action: "plan" })).rejects.toMatchObject({
      details: { reason: "runner_connection_host_mismatch" },
      message: "The saved execution connection points to another Host. Reconnect the configured Host before running.",
    });
    expect(minted).toBe(false);
  });

  test("personal Host pages are exhausted before choosing a credential", async () => {
    let pages = 0;
    let minted = false;
    const manager = makeManager({
      connections: [],
      ownedPages: [[takoformConnection({ id: "first", scope: "personal", workspaceId: undefined })],
        [takoformConnection({ id: "second", scope: "personal", workspaceId: undefined })]],
      onListOwned: () => { pages += 1; },
      onMint: () => { minted = true; },
      fetchImpl: (async () => { throw new Error("Host traffic must not start"); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1",
      runId: "run_ambiguous_pages", action: "plan" })).rejects.toMatchObject({
      details: { reason: "runner_connection_ambiguous" },
      message: expect.stringContaining("Multiple verified connections"),
    });
    expect(pages).toBe(2);
    expect(minted).toBe(false);
  });

  test("workspace and personal Host allowances are ambiguous without an explicit payer", async () => {
    let minted = false;
    const manager = makeManager({
      connections: [takoformConnection({ id: "workspace-host" })],
      ownedConnections: [takoformConnection({ id: "personal-host", scope: "personal",
        workspaceId: undefined, ownerAccountId: "acct_owner_1" })],
      onMint: () => { minted = true; },
      fetchImpl: (async () => { throw new Error("Host traffic must not start"); }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1",
      runId: "run_two_payers", action: "plan" })).rejects.toMatchObject({
      details: { reason: "runner_connection_ambiguous" },
      message: expect.stringContaining("Multiple verified connections"),
    });
    expect(minted).toBe(false);
  });
  test("rejects unpinned image references at construction", () => {
    expect(() =>
      createTakoformEphemeralRunnerManager({
        env: {
          TAKOSUMI_ENVIRONMENT: "production",
          TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
          TAKOSUMI_TAKOFORM_RUNNER_IMAGE: "ghcr.io/takos-inc/takosumi-runner:edge-v2",
        },
        store: { listConnections: async () => [], getCapsule: async () => undefined },
        vault: { mint: async () => ({ env: {} }) },
        fetchImpl: fetch,
      }),
    ).toThrow();
  });

  test("fails fast with takoserver_connection_required when workspace has no verified Takoserver connection", async () => {
    let fetchCalls = 0;
    const manager = makeManager({
      connections: [],
      fetchImpl: (async () => {
        fetchCalls += 1;
        return Response.json({});
      }) as typeof fetch,
    });
    let caught: unknown;
    try {
      await manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1", runId: "run_1", action: "plan" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenTofuControllerError);
    expect((caught as OpenTofuControllerError).code).toBe("failed_precondition");
    expect((caught as OpenTofuControllerError).details).toEqual({ reason: "takoserver_connection_required" });
    expect(fetchCalls).toBe(0);
  });

  test("fails fast with runner_payment_method_required before POST /resources when billing/status is not ready", async () => {
    const calls: string[] = [];
    const manager = makeManager({
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return Response.json({ baseUrl: BASE_URL });
        }
        if (url === OFFERINGS_URL) return available();
        if (url === `${BASE_URL}/billing/status`) {
          return Response.json({ paymentMethodReady: false, allowanceReady: false });
        }
        throw new Error(`unexpected call: ${url}`);
      }) as typeof fetch,
    });
    let caught: unknown;
    try {
      await manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "run_2", action: "source_sync" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenTofuControllerError);
    expect((caught as OpenTofuControllerError).details).toEqual({ reason: "runner_payment_method_required" });
    expect((caught as OpenTofuControllerError).message).toContain("https://account.takoserver.com/account/payment-method");
    expect(calls.some((entry) => entry.startsWith("POST "))).toBe(false);
  });

  test("an unavailable execution destination never suggests buying access or falls through to a charge", async () => {
    for (const offer of [{ items: [] }, { items: [
      { id: "first", revision: "1", form: CONTAINER_FORM },
      { id: "second", revision: "1", form: CONTAINER_FORM },
    ] }]) {
      const calls: string[] = [];
      const manager = makeManager({
        fetchImpl: (async (input: RequestInfo | URL) => {
          calls.push(String(input));
          return String(input) === OFFERINGS_URL ? Response.json(offer) : Response.json({ baseUrl: BASE_URL });
        }) as typeof fetch,
      });
      await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "no-offer", action: "source_sync" }))
        .rejects.toMatchObject({ details: { reason: "runner_host_unavailable" } });
      expect(calls).toEqual([`${HOST_ORIGIN}/.well-known/takoform`, OFFERINGS_URL]);
    }
  });

  test("uncertain, revoked, denied and mismatched billing states never create or pick a different allowance", async () => {
    for (const [reply, reason] of [
      [() => { throw new Error("network unavailable"); }, "runner_host_unavailable"],
      [() => new Response(null, { status: 401 }), "runner_connection_unverified"],
      [() => new Response(null, { status: 403 }), "runner_billing_permission_required"],
      [() => new Response(null, { status: 503 }), "runner_host_unavailable"],
      [() => Response.redirect("https://example.com"), "runner_host_unavailable"],
      [() => Response.json({}), "runner_host_unavailable"],
      [() => Response.json({ paymentMethodReady: true, allowanceReady: false }), "payment_required"],
      [() => Response.json({ paymentMethodReady: true, allowanceReady: true }), "runner_host_unavailable"],
      [() => Response.json({ paymentMethodReady: true, allowanceReady: true, allowanceId: "new_1" }), "runner_connection_unverified"],
    ] as const) {
      const calls: string[] = [];
      const manager = makeManager({
        runnerPresets: JSON.stringify([{ id: "host-current", label: "Takoserver", endpoint: HOST_ORIGIN, autoConnect: true }]),
        connections: [takoformConnection({ scopeHints: { providerSettings: { endpoint: HOST_ORIGIN } } })],
        mintEnv: { TAKOFORM_ENDPOINT: HOST_ORIGIN, TAKOFORM_TOKEN: "test", TAKOFORM_ALLOWANCE_ID: "old_1" },
        fetchImpl: (async (input: RequestInfo | URL) => {
          calls.push(String(input));
          if (String(input) === OFFERINGS_URL) return available();
          if (String(input) === `${BASE_URL}/billing/status`) return reply();
          return Response.json({ baseUrl: BASE_URL });
        }) as typeof fetch,
      });
      await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "closed", action: "source_sync" }))
        .rejects.toMatchObject({ details: { reason } });
      expect(calls).toEqual([`${HOST_ORIGIN}/.well-known/takoform`, OFFERINGS_URL, `${BASE_URL}/billing/status`]);
    }
  });

  test("maps HTTP 402 from POST /resources to payment_required", async () => {
    const manager = makeManager({
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return Response.json({ baseUrl: BASE_URL });
        }
        if (url === `${BASE_URL}/billing/status`) {
          return Response.json({ paymentMethodReady: true, allowanceReady: true, allowanceId: "alw_1" });
        }
        if (url === OFFERINGS_URL) {
          return Response.json({
            items: [{ id: "off_container_1", revision: "rev_1", form: CONTAINER_FORM }],
          });
        }
        if (url === `${BASE_URL}/resources` && init?.method === "POST") {
          return Response.json(
            { type: "https://takoform.com/v1/problems/payment-required", detail: "Payment method required." },
            { status: 402 },
          );
        }
        throw new Error(`unexpected call: ${init?.method ?? "GET"} ${url}`);
      }) as typeof fetch,
    });
    let caught: unknown;
    try {
      await manager.provisionForWorkspace({ workspaceId: "ws_1", capsuleId: "cap_1", runId: "run_3", action: "plan" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenTofuControllerError);
    expect((caught as OpenTofuControllerError).details).toEqual({ reason: "payment_required" });
    expect((caught as OpenTofuControllerError).message).toBe("Confirm the execution contract and spending limit before retrying.");
  });

  test("provisions ephemeral public Container/2.0.0 with bearer auth, polls 202, waits healthz, and deletes with expected-generation", async () => {
    let postedBody: Record<string, unknown> | undefined;
    let deletedHeaders: Headers | undefined;
    let deletedUrl = "";
    let opPolls = 0;

    const manager = makeManager({
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return Response.json({ baseUrl: BASE_URL });
        }
        if (url === `${BASE_URL}/billing/status`) {
          return Response.json({ paymentMethodReady: true, allowanceReady: true });
        }
        if (url === `${BASE_URL}/allowances?status=active`) {
          return Response.json({ items: [{ id: "alw_active_1", status: "active" }] });
        }
        if (url === OFFERINGS_URL) {
          return Response.json({
            items: [{ id: "off_container_v2", revision: "rev_1", form: CONTAINER_FORM }],
          });
        }
        if (url === `${BASE_URL}/resources` && method === "POST") {
          postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({ id: "op_create_1", resourceUid: "res_run_1" }, { status: 202 });
        }
        if (url === `${BASE_URL}/operations/op_create_1` && method === "GET") {
          opPolls += 1;
          return Response.json(
            opPolls === 1
              ? { id: "op_create_1", status: "running" }
              : { id: "op_create_1", status: "succeeded", resourceUid: "res_run_1" },
          );
        }
        if (url === `${BASE_URL}/resources/res_run_1` && method === "GET") {
          return Response.json({
            uid: "res_run_1",
            generation: 3,
            output: { url: `${RUNNER_PUBLIC_URL}/ignored-path` },
          });
        }
        if (url === `${RUNNER_PUBLIC_URL}/healthz` && method === "GET") {
          return Response.json({ ok: true });
        }
        if (url === `${BASE_URL}/resources/res_run_1` && method === "DELETE") {
          deletedUrl = url;
          deletedHeaders = new Headers(init?.headers);
          return Response.json({ id: "op_delete_1" }, { status: 202 });
        }
        if (url === `${BASE_URL}/operations/op_delete_1` && method === "GET") {
          return Response.json({ id: "op_delete_1", status: "succeeded", resourceUid: "res_run_1" });
        }
        throw new Error(`unexpected call: ${method} ${url}`);
      }) as typeof fetch,
    });

    const lease = await manager.provisionForWorkspace({
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      runId: "run_happy_1",
      action: "apply",
    });

    expect(lease.runnerUrl).toBe(RUNNER_PUBLIC_URL);
    expect(lease.resourceUid).toBe("res_run_1");
    expect(lease.runnerAuthToken).toMatch(/^[0-9a-f]{64}$/u);
    expect(lease.runnerAuthToken).not.toBe("host-token-fixture");

    expect(postedBody?.form).toBe(CONTAINER_FORM);
    const spec = postedBody?.spec as Record<string, unknown>;
    expect(spec.image).toBe(PINNED_IMAGE);
    expect(spec.exposure).toBe("public");
    expect(spec.requiredSecrets).toEqual(["TAKOSUMI_RUNNER_AUTH_TOKEN"]);
    expect(spec.env).toMatchObject({ TAKOSUMI_RUNNER_FILE_BOUNDARY: "required" });
    expect((postedBody?.privateInputs as Record<string, string>).TAKOSUMI_RUNNER_AUTH_TOKEN).toBe(
      lease.runnerAuthToken,
    );
    expect(postedBody?.settlement).toEqual({
      offering: { id: "off_container_v2", revision: "rev_1" },
      allowanceId: "alw_active_1",
    });

    await lease.cleanup();
    // Second cleanup call is a no-op.
    await lease.cleanup();
    expect(deletedUrl).toBe(`${BASE_URL}/resources/res_run_1`);
    expect(deletedHeaders?.get("expected-generation")).toBe("3");
    expect(deletedHeaders?.get("authorization")).toBe("Bearer host-token-fixture");
  });

  test("personal Runner credentials follow the app owner, never the Workspace owner", async () => {
    let cleanedUp = false;
    let queriedAccount: string | undefined;
    const manager = makeManager({
      connections: [],
      workspaceOwnerUserId: "another_workspace_owner",
      onListOwned: (accountId) => { queriedAccount = accountId; },
      ownedConnections: [
        takoformConnection({
          id: "conn_personal_1",
          scope: "personal",
          workspaceId: undefined,
          ownerAccountId: "acct_owner_1",
        }),
      ],
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return Response.json({ baseUrl: BASE_URL });
        }
        if (url === `${BASE_URL}/billing/status`) {
          return Response.json({
            paymentMethodReady: true,
            allowanceReady: true,
            allowanceId: "alw_personal_1",
          });
        }
        if (url === OFFERINGS_URL) {
          return Response.json({
            items: [{ id: "off_container_v2", revision: "rev_2", form: CONTAINER_FORM }],
          });
        }
        if (url === `${BASE_URL}/resources` && method === "POST") {
          return Response.json({ uid: "res_personal_1", generation: 1 }, { status: 201 });
        }
        if (url === `${BASE_URL}/resources/res_personal_1` && method === "GET") {
          return Response.json({
            uid: "res_personal_1",
            generation: 1,
            output: { url: RUNNER_PUBLIC_URL },
          });
        }
        if (url === `${RUNNER_PUBLIC_URL}/healthz` && method === "GET") {
          return Response.json({ ok: true });
        }
        if (url === `${BASE_URL}/resources/res_personal_1` && method === "DELETE") {
          cleanedUp = true;
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected call: ${method} ${url}`);
      }) as typeof fetch,
    });

    const lease = await manager.provisionForWorkspace({
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      runId: "run_personal_1",
      action: "plan",
    });
    expect(lease.resourceUid).toBe("res_personal_1");
    expect(queriedAccount).toBe("acct_owner_1");
    await lease.cleanup();
    expect(cleanedUp).toBe(true);
  });

  test("pre-app source sync uses the admitted actor's personal Host connection", async () => {
    let queriedAccount: string | undefined;
    let minted: readonly string[] | undefined;
    const manager = makeManager({
      connections: [], workspaceOwnerUserId: "another_workspace_owner",
      ownedConnections: [takoformConnection({ id: "conn_installer", scope: "personal", workspaceId: undefined,
        ownerAccountId: "acct_owner_1" })],
      onListOwned: (accountId) => { queriedAccount = accountId; },
      onMint: (ids) => { minted = ids; },
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input) === `${HOST_ORIGIN}/.well-known/takoform`) return Response.json({ baseUrl: BASE_URL });
        if (String(input) === OFFERINGS_URL) return available();
        if (String(input) === `${BASE_URL}/billing/status`) return Response.json({ paymentMethodReady: false, allowanceReady: false });
        throw new Error(`unexpected request ${String(input)}`);
      }) as typeof fetch,
    });
    await expect(manager.provisionForWorkspace({ workspaceId: "ws_1", runId: "run_preapp", action: "source_sync" }))
      .rejects.toMatchObject({ details: { reason: "runner_payment_method_required" } });
    expect(queriedAccount).toBe("acct_owner_1");
    expect(minted).toEqual(["conn_installer"]);
  });
});

describe("OpenTofuRunnerRelay fail-closed remote runner guard", () => {
  test("returns 503 runner_host_unavailable and never calls super.containerFetch when required mode has no remote target", async () => {
    let superCalled = false;
    class SpyContainer extends LocalContainerRuntime<CloudflareWorkerEnv> {
      override containerFetch(): Promise<Response> {
        superCalled = true;
        return Promise.resolve(Response.json({ leaked: true }));
      }
    }
    const Relay = createOpenTofuRunnerRelayClass(SpyContainer, { containerRuntimeAvailable: true });
    const relay = new Relay(makeMemoryCtx(), {
      TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    } as CloudflareWorkerEnv);

    const response = await relay.fetch(
      new Request("https://opentofu-runner.internal/runs/run_1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "takosumi.opentofu-run@v1", action: "source_sync", runId: "run_1", request: {} }),
      }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "Takoserver remote runner target is required",
      errorCode: "runner_host_unavailable",
    });
    expect(superCalled).toBe(false);
    await expect(
      relay.containerFetch(new Request("https://opentofu-runner.internal/healthz")),
    ).rejects.toThrow("Takoserver remote runner target is required");
    expect(superCalled).toBe(false);
  });

  test("rejects incomplete remote runner headers with 400", async () => {
    const Relay = createOpenTofuRunnerRelayClass(LocalContainerRuntime, { containerRuntimeAvailable: true });
    const relay = new Relay(makeMemoryCtx(), {
      TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    } as CloudflareWorkerEnv);

    const response = await relay.fetch(
      new Request("https://opentofu-runner.internal/runs/run_1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [REMOTE_RUNNER_URL_HEADER]: RUNNER_PUBLIC_URL,
          // intentionally omitting REMOTE_RUNNER_AUTH_HEADER
        },
        body: JSON.stringify({}),
      }),
    );
    expect(response.status).toBe(400);
  });
});
