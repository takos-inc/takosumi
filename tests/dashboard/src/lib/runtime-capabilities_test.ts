import { expect, test } from "bun:test";
import { initializeTakosumiRuntimeCapabilities, loadTakosumiRuntimeCapabilities, runtimeDiscoveryState, runtimeStoreUrl } from "../../../../dashboard/src/lib/runtime-capabilities.ts";
import { getTcsServers } from "../../../../dashboard/src/lib/tcs-servers.ts";

const capabilities = {
  apiVersion: "takosumi.dev/v1alpha1",
  resources: { Stack: true },
  adapters: { opentofu: true },
  identity: {
    oidc_issuer: true,
    external_oidc_login: true,
    workload_identity: false,
  },
  operator: {
    multi_tenant_workspaces: false,
    workspace_members: false,
    runner_pools: false,
    operator_connections: false,
    target_catalog: false,
    db_backed_configuration: false,
    cli_api_operations: false,
    usage_showback: true,
    audit_evidence: false,
  },
  extensions: [],
} as const;

test("dashboard reads valid projected capabilities in one request", async () => {
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    requests.push(String(input));
    return Response.json({ capabilities });
  };

  expect(await loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example"))
    .toEqual(capabilities);
  expect(requests).toEqual(["https://operator.example/.well-known/takosumi?include=capabilities"]);
});

test("dashboard falls back to the canonical endpoint for an invalid projection", async () => {
  const fetchImpl: typeof fetch = async (input) =>
    new URL(String(input)).pathname === "/.well-known/takosumi"
      ? Response.json({ capabilities: { identity: {} } })
      : Response.json(capabilities);

  expect(await loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example"))
    .toEqual(capabilities);
});

test("dashboard loads feature truth from same-origin Takosumi discovery", async () => {
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/.well-known/takosumi?include=capabilities")) {
      return Response.json({
        api_versions: ["takosumi.dev/v1alpha1"],
        features: {},
        endpoints: {
          api: "https://operator.example/api/v1",
          capabilities: "https://operator.example/custom/capabilities",
          openapi: "https://operator.example/openapi.json",
          oidc_issuer: "https://operator.example",
        },
      });
    }
    return Response.json(capabilities);
  };

  const loaded = await loadTakosumiRuntimeCapabilities(
    fetchImpl,
    "https://operator.example",
  );

  expect(loaded.operator.usage_showback).toBe(true);
  expect(requests).toEqual([
    "https://operator.example/.well-known/takosumi?include=capabilities",
    "https://operator.example/custom/capabilities",
  ]);
});

test("dashboard rejects cross-origin capability endpoints", async () => {
  const fetchImpl: typeof fetch = async () =>
    Response.json({
      api_versions: ["takosumi.dev/v1alpha1"],
      features: {},
      endpoints: {
        api: "https://operator.example/api/v1",
        capabilities: "https://untrusted.example/api/v1/capabilities",
        openapi: "https://operator.example/openapi.json",
        oidc_issuer: "https://operator.example",
      },
    });

  await expect(
    loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example"),
  ).rejects.toThrow("same-origin");
});

test("runtime discovery selects a store without rebuilding and clears stale endpoints", async () => {
  let endpoint: string | undefined = "https://store.operator.example/public/";
  const fetchImpl: typeof fetch = async (input) =>
    String(input).endsWith("/.well-known/takosumi?include=capabilities")
      ? Response.json({ endpoints: { extensions: { "takosumi.tcs-store.v1": endpoint } } })
      : Response.json(capabilities);
  try {
    await loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example");
    expect(runtimeStoreUrl()).toBe("https://store.operator.example/public/");
    expect(getTcsServers()[0]).toEqual({ base: "https://store.operator.example/public", isDefault: true });
    for (endpoint of ["https://user:secret@store.operator.example", undefined]) {
      await loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example");
      expect(runtimeStoreUrl()).toBeUndefined();
    }
  } finally {
    endpoint = undefined;
    await loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example");
  }
});

test("dashboard rejects capability documents without provider-neutral resources", async () => {
  const fetchImpl: typeof fetch = async (input) => {
    if (String(input).endsWith("/.well-known/takosumi?include=capabilities")) {
      return Response.json({
        api_versions: ["takosumi.dev/v1alpha1"],
        features: {},
        endpoints: {
          api: "https://operator.example/api/v1",
          capabilities: "https://operator.example/api/v1/capabilities",
          openapi: "https://operator.example/openapi.json",
          oidc_issuer: "https://operator.example",
        },
      });
    }
    const { resources: _resources, ...untyped } = capabilities;
    return Response.json(untyped);
  };

  await expect(
    loadTakosumiRuntimeCapabilities(fetchImpl, "https://operator.example"),
  ).rejects.toThrow("response is invalid");
});

test("runtime discovery shares startup and can retry a failed read", async () => {
  const first = Promise.withResolvers<Response>();
  let reads = 0;
  const fetchImpl: typeof fetch = async (_input, request) => {
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    return ++reads === 1 ? first.promise : Response.json({ capabilities });
  };
  const origin = "https://operator.example";
  const inflight = initializeTakosumiRuntimeCapabilities(fetchImpl, origin);
  expect(initializeTakosumiRuntimeCapabilities(fetchImpl, origin)).toBe(inflight);
  expect(runtimeDiscoveryState()).toBe("loading");
  first.resolve(Response.json({}, { status: 503 }));
  expect(await inflight).toBeUndefined();
  expect(runtimeDiscoveryState()).toBe("unavailable");

  await expect(initializeTakosumiRuntimeCapabilities(fetchImpl, origin)).resolves.toEqual(capabilities);
  expect(runtimeDiscoveryState()).toBe("ready");
  expect(reads).toBe(2);
});
