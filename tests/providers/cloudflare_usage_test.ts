// takos-secret-scan: synthetic - local unit tests with fake Cloudflare API responses only.
import { describe, expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract/connections";
import { readCloudflareUsage } from "../../providers/cloudflare/usage.ts";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

function fakeCloudflareConnection(): ProviderConnection {
  return {
    id: "conn_cf_usage_1",
    ownerAccountId: "tsub_alice",
    provider: "cloudflare/cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    credentialRecipe: {
      id: "cloudflare",
      authMode: "api_token",
      secretPartition: "provider-credentials",
    },
    scope: "personal",
    status: "verified",
    materialization: "secret",
    envNames: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
    scopeHints: {
      providerSettings: {
        accountId: ACCOUNT_ID,
      },
    },
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
}

function staticEvidence() {
  return {
    connectionId: "conn_cf_usage_1",
    provider: "cloudflare/cloudflare",
    temporary: false,
    ttlEnforced: false,
    issuer: "cloudflare_api_token_vending",
  };
}

describe("Cloudflare native usage driver", () => {
  test("returns active subscription plan and billing period when Billing Read is granted", async () => {
    const summary = await readCloudflareUsage({
      connection: fakeCloudflareConnection(),
      values: {
        CLOUDFLARE_API_TOKEN: "synthetic-cf-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        expect(url).toBe(
          `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/subscriptions`,
        );
        return Response.json({
          success: true,
          result: [
            {
              state: "Paid",
              price: 5,
              currency: "USD",
              current_period_start: "2026-12-01T00:00:00Z",
              current_period_end: "2027-01-01T00:00:00Z",
              rate_plan: {
                id: "workers_paid",
                public_name: "Workers Paid",
              },
            },
          ],
        });
      },
    });

    expect(summary).toEqual({
      status: "available",
      asOf: NOW.toISOString(),
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2027-01-01T00:00:00.000Z",
      manageUrl: `https://dash.cloudflare.com/${ACCOUNT_ID}`,
      budgets: [
        {
          asset: "USD",
          spent: "5",
          label: "Workers Paid",
          periodStart: "2026-12-01T00:00:00.000Z",
          periodEnd: "2027-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  test("returns unsupported with dashboard manageUrl for minimal tokens lacking Billing Read (403)", async () => {
    const summary = await readCloudflareUsage({
      connection: fakeCloudflareConnection(),
      values: {
        CLOUDFLARE_API_TOKEN: "synthetic-minimal-workers-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () => new Response(JSON.stringify({ success: false }), { status: 403 }),
    });

    expect(summary).toEqual({
      status: "unsupported",
      asOf: NOW.toISOString(),
      manageUrl: `https://dash.cloudflare.com/${ACCOUNT_ID}`,
      reason: "scope_not_granted",
    });
  });

  test("returns unavailable on 401, redirects, opaqueredirect, or network error without throwing", async () => {
    const unauth = await readCloudflareUsage({
      connection: fakeCloudflareConnection(),
      values: {
        CLOUDFLARE_API_TOKEN: "synthetic-expired-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () => new Response("unauthorized", { status: 401 }),
    });
    expect(unauth.status).toBe("unavailable");
    expect(unauth.reason).toBe("unauthorized");

    const redirected = await readCloudflareUsage({
      connection: fakeCloudflareConnection(),
      values: {
        CLOUDFLARE_API_TOKEN: "synthetic-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example" },
        }),
    });
    expect(redirected.status).toBe("unavailable");
    expect(redirected.reason).toBe("provider_unreachable");

    const opaque = await readCloudflareUsage({
      connection: fakeCloudflareConnection(),
      values: {
        CLOUDFLARE_API_TOKEN: "synthetic-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () =>
        ({
          type: "opaqueredirect",
          ok: false,
          status: 0,
          body: null,
          text: async () => "",
        }) as unknown as Response,
    });
    expect(opaque.status).toBe("unavailable");
    expect(opaque.reason).toBe("provider_unreachable");

    const network = await readCloudflareUsage({
      connection: fakeCloudflareConnection(),
      values: {
        CLOUDFLARE_API_TOKEN: "synthetic-token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(network.status).toBe("unavailable");
    expect(network.reason).toBe("provider_unreachable");
  });
});
