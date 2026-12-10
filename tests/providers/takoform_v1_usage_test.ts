// takos-secret-scan: synthetic — local unit tests with fake Takoform v1 responses only.
import { describe, expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract/connections";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../providers/credential-recipes.generated.ts";
import { readTakoformV1Usage } from "../../providers/takoform-v1/usage.ts";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function fakeConnection(
  overrides: Partial<ProviderConnection> = {},
): ProviderConnection {
  return {
    id: "conn_takoform_usage_1",
    ownerAccountId: "tsub_alice",
    provider: "takos-inc/edge",
    providerSource: "registry.opentofu.org/takos-inc/edge",
    credentialRecipe: {
      id: "takoform-v1",
      authMode: "direct_login",
      secretPartition: "provider-credentials",
    },
    scope: "personal",
    status: "verified",
    materialization: "secret",
    envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN", "TAKOFORM_ALLOWANCE_ID"],
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...overrides,
  };
}

function staticEvidence() {
  return {
    connectionId: "conn_takoform_usage_1",
    provider: "takos-inc/edge",
    temporary: false,
    ttlEnforced: false,
    issuer: "takoform_v1",
  };
}

describe("Takoform v1 native usage driver", () => {
  test("discovers /.well-known/takoform and merges /billing/summary and /allowances into budgets", async () => {
    const requestedUrls: string[] = [];
    const fakeToken = "synthetic-takoform-bearer-token-value";
    const summary = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: fakeToken,
        TAKOFORM_ALLOWANCE_ID: "alw_primary",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url, init) => {
        requestedUrls.push(url);
        if (url === "https://edge.example.com/.well-known/takoform") {
          return Response.json({
            v1: {
              baseUrl: "https://edge.example.com/takoform/v1",
              manageUrl: "https://edge.example.com/billing",
            },
          });
        }
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(`Bearer ${fakeToken}`);
        if (url === "https://edge.example.com/takoform/v1/billing/summary") {
          return Response.json({
            periodStart: "2026-12-01T00:00:00Z",
            periodEnd: "2026-12-31T23:59:59Z",
            currencies: [
              {
                asset: "USD",
                estimatedSpend: "1.25",
                availableBalance: "3.75",
                activeAllowances: 1,
              },
            ],
          });
        }
        if (url === "https://edge.example.com/takoform/v1/allowances") {
          return Response.json({
            allowances: [
              {
                id: "alw_primary",
                status: "active",
                asset: "USD",
                fundedAmount: "5.00",
                remainingAmount: "3.75",
                expiresAt: "2026-12-31T23:59:59Z",
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(requestedUrls).toEqual([
      "https://edge.example.com/.well-known/takoform",
      "https://edge.example.com/takoform/v1/billing/summary",
      "https://edge.example.com/takoform/v1/allowances",
    ]);
    expect(summary).toEqual({
      status: "available",
      asOf: NOW.toISOString(),
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2026-12-31T23:59:59.000Z",
      manageUrl: "https://edge.example.com/billing",
      budgets: [
        {
          asset: "USD",
          spent: "1.25",
          remaining: "3.75",
          limit: "5.00",
          activeAllowances: 1,
          periodEnd: "2026-12-31T23:59:59.000Z",
        },
      ],
    });
    expect(JSON.stringify(summary)).not.toContain(fakeToken);
  });

  test("returns unsupported cleanly when host does not implement Settlement (404 / 501)", async () => {
    const summary = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://nosettle.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url.endsWith("/.well-known/takoform")) {
          return Response.json({
            v1: { baseUrl: "https://nosettle.example.com/v1" },
          });
        }
        return new Response("Not Implemented", { status: 501 });
      },
    });
    expect(summary).toEqual({
      status: "unsupported",
      asOf: NOW.toISOString(),
    });
  });

  test("returns unavailable on 401 without echoing secret material", async () => {
    const token = "synthetic-secret-token-never-echo";
    const summary = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: token,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url.endsWith("/.well-known/takoform")) {
          return Response.json({
            v1: { baseUrl: "https://edge.example.com/v1" },
          });
        }
        return new Response(`Invalid token ${token}`, { status: 401 });
      },
    });
    expect(summary).toEqual({
      status: "unavailable",
      asOf: NOW.toISOString(),
      reason: "unauthorized",
    });
    expect(JSON.stringify(summary)).not.toContain(token);
  });

  test("rejects private, loopback, and non-HTTPS endpoints before making any network request", async () => {
    let fetchCalls = 0;
    for (const badEndpoint of [
      "https://127.0.0.1",
      "https://10.0.0.5",
      "https://169.254.169.254",
      "http://edge.example.com",
      "https://user:pass@edge.example.com",
    ]) {
      const summary = await readTakoformV1Usage({
        connection: fakeConnection(),
        values: {
          TAKOFORM_ENDPOINT: badEndpoint,
          TAKOFORM_TOKEN: "synthetic-token",
        },
        files: [],
        now: () => NOW,
        staticEvidence,
        fetch: async () => {
          fetchCalls += 1;
          return Response.json({});
        },
      });
      expect(summary.status).toBe("unavailable");
      expect(summary.reason).toBe("invalid_endpoint");
    }
    expect(fetchCalls).toBe(0);
  });

  test("credential recipe setup guides use consumer language without OpenTofu or Stack jargon", () => {
    for (const recipe of REFERENCE_CREDENTIAL_RECIPES) {
      for (const mode of Object.values(recipe.authModes)) {
        const steps = mode.presentation?.setupGuide?.steps ?? [];
        for (const step of steps) {
          for (const text of Object.values(step)) {
            expect(text).not.toMatch(/OpenTofu|Terraform|\bStack\b/iu);
          }
        }
      }
    }
  });
});
