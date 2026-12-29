// takos-secret-scan: synthetic - local route/auth tests with synthetic credentials only.
import { describe, expect, test } from "bun:test";
import { handleAuthenticatedControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { handleConnections } from "../../../../accounts/service/src/control/connections.ts";
import { createEphemeralAccountsHandler } from "../../../../accounts/service/src/mod.ts";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { StaticSecretConnectionVault } from "../../../../core/adapters/vault/mod.ts";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { createInMemoryInterfaceStores } from "../../../../core/domains/interfaces/mod.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../../providers/credential-recipes.generated.ts";
import {
  REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  REFERENCE_CREDENTIAL_RECIPE_DRIVERS,
} from "../../../../providers/registry.ts";
import type { CredentialRecipeDriverRegistry } from "takosumi-contract/credential-recipe-host";

const TEST_PASSPHRASE = "connection-usage-route-test-secret-32bytes!";

async function buildUsageHarness(options: {
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly drivers?: CredentialRecipeDriverRegistry;
} = {}) {
  const controlStore = new InMemoryOpenTofuControlStore();
  const recipeById = new Map(
    REFERENCE_CREDENTIAL_RECIPES.map((recipe) => [recipe.id, recipe]),
  );
  const crypto = new PartitionedSecretBoundaryCrypto({
    globalPassphrase: TEST_PASSPHRASE,
  });
  const drivers = options.drivers ?? REFERENCE_CREDENTIAL_RECIPE_DRIVERS;
  const vault = new StaticSecretConnectionVault({
    store: controlStore,
    crypto,
    credentialRecipeResolver: (id) => recipeById.get(id),
    credentialDrivers: drivers,
    ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
  });
  const service = await createTakosumiService({
    ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
    credentialRecipeDrivers: drivers,
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_ENVIRONMENT: "test", TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: controlStore,
    opentofuConnectionVault: vault,
    interfaceStores: createInMemoryInterfaceStores(),
  });
  const operations = service.operations as unknown as ControlPlaneOperations;
  const store = new InMemoryAccountsStore();
  return { operations, store, controlStore, vault };
}

function callUsageRoute(input: {
  readonly operations: ControlPlaneOperations;
  readonly store: InMemoryAccountsStore;
  readonly connectionId: string;
  readonly rawConnectionSegment?: string;
  readonly subject: string;
  readonly method?: string;
  readonly appIds?: readonly string[];
}) {
  const method = input.method ?? "GET";
  const segment = input.rawConnectionSegment ?? encodeURIComponent(input.connectionId);
  const url = new URL(`https://app.example.test/api/v1/connections/${segment}/usage`);
  const request = new Request(url.toString(), { method });
  if (input.appIds !== undefined) {
    return handleConnections(
      {
        request,
        url,
        operations: input.operations,
        store: input.store,
        session: {
          subject: input.subject,
          appIds: input.appIds,
        },
      },
      ["connections", segment, "usage"],
      method,
    );
  }
  return handleAuthenticatedControlRoute({
    request,
    url,
    operations: input.operations,
    store: input.store,
    subject: input.subject,
    credential: "session",
  });
}

describe("GET /api/v1/connections/:id/usage", () => {
  test("returns provider-reported usage for owner with no-store and hides connection from non-owners and app-scoped tokens", async () => {
    const secretToken = "synthetic-super-secret-takoform-token-999";
    const { operations, store, controlStore } = await buildUsageHarness({
      fetchImpl: async (url) => {
        if (url === "https://host.example/.well-known/takoform") {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://host.example/takoform/v1",
            manageUrl: "https://host.example/billing",
          });
        }
        if (url === "https://host.example/takoform/v1/billing/summary") {
          return Response.json({
            periodStart: "2026-12-01T00:00:00Z",
            periodEnd: "2026-12-31T23:59:59Z",
            currencies: [
              { asset: "USD", estimatedSpend: "0.40", availableBalance: "4.60" },
            ],
          }, {
            headers: {
              "x-takoform-resume-url":
                `https://host.example/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
            },
          });
        }
        if (url === "https://host.example/takoform/v1/allowances?status=active") {
          return Response.json({
            items: [
              {
                id: "alw_1",
                status: "active",
                asset: "USD",
                maxAmount: "5.00",
                chargedAmount: "0.30",
                heldAmount: "0.10",
                availableAmount: "4.60",
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const created = await operations.createConnection(
      {
        ownerAccountId: "tsub_usage_owner_1",
        scope: "personal",
        provider: "registry.opentofu.org/takos-inc/edge",
        credentialRecipe: {
          id: "takoform-v1",
          authMode: "direct_login",
          secretPartition: "provider-credentials",
        },
        values: {
          TAKOFORM_ENDPOINT: "https://host.example",
          TAKOFORM_TOKEN: secretToken,
          TAKOFORM_ALLOWANCE_ID: "alw_1",
        },
      },
      undefined,
      "tsub_usage_owner_1",
    );
    await controlStore.putConnection({
      ...created.connection,
      status: "verified",
      updatedAt: new Date().toISOString(),
    });

    // Owner succeeds with no-store and zero token leakage.
    const okRes = await callUsageRoute({
      operations,
      store,
      connectionId: created.connection.id,
      subject: "tsub_usage_owner_1",
    });
    expect(okRes).toBeDefined();
    expect(okRes!.status).toBe(200);
    expect(okRes!.headers.get("cache-control")).toBe("no-store");
    const rawBody = await okRes!.text();
    expect(rawBody).not.toContain(secretToken);
    const body = JSON.parse(rawBody) as {
      usage: {
        status: string;
        budgets?: { asset: string; spent?: string; spentIsEstimate?: boolean; held?: string; remaining?: string; limit?: string }[];
        resumeUrl?: string;
      };
    };
    expect(body.usage.status, JSON.stringify(body.usage)).toBe("available");
    expect(body.usage.budgets?.[0]?.asset).toBe("USD");
    expect(body.usage.budgets?.[0]?.spent).toBe("0.40");
    expect(body.usage.budgets?.[0]?.spentIsEstimate).toBe(true);
    expect(body.usage.budgets?.[0]?.held).toBe("0.10");
    expect(body.usage.budgets?.[0]?.remaining).toBe("4.60");
    expect(body.usage.budgets?.[0]?.limit).toBe("5.00");
    expect(body.usage.resumeUrl).toBe(
      `https://host.example/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
    );

    for (const credential of ["oauth-access-token", "personal-access-token"] as const) {
      const url = new URL(`https://app.example.test/api/v1/connections/${created.connection.id}/usage`);
      const apiRead = await handleConnections({
        request: new Request(url),
        url,
        operations,
        store,
        session: { subject: "tsub_usage_owner_1", credential },
      }, ["connections", created.connection.id, "usage"], "GET");
      expect(apiRead?.status).toBe(200);
      const details = await apiRead!.json() as { usage: Record<string, unknown> };
      expect(details.usage.status).toBe("available");
      expect(details.usage).not.toHaveProperty("resumeUrl");
    }

    // Non-owner receives non-disclosing 404.
    const bobRes = await callUsageRoute({
      operations,
      store,
      connectionId: created.connection.id,
      subject: "tsub_usage_bob",
    });
    expect(bobRes!.status).toBe(404);

    // App-scoped token receives non-disclosing 404.
    const appRes = await callUsageRoute({
      operations,
      store,
      connectionId: created.connection.id,
      subject: "tsub_usage_owner_1",
      appIds: ["cap_1"],
    });
    expect(appRes!.status).toBe(404);

    // Malformed percent-encoding in connection ID returns 404 (never throws URIError).
    const malformedRes = await callUsageRoute({
      operations,
      store,
      connectionId: "unused",
      rawConnectionSegment: "%ZZ",
      subject: "tsub_usage_owner_1",
    });
    expect(malformedRes!.status).toBe(404);

    // Non-GET returns 405.
    const postRes = await callUsageRoute({
      operations,
      store,
      connectionId: created.connection.id,
      subject: "tsub_usage_owner_1",
      method: "POST",
    });
    expect(postRes!.status).toBe(405);
  });

  test("returns unsupported cleanly for providers without a readUsage driver and 404 for operator connections", async () => {
    const { operations, store, controlStore } = await buildUsageHarness();
    const awsConn = await operations.createConnection(
      {
        ownerAccountId: "tsub_usage_owner_2",
        scope: "personal",
        provider: "registry.opentofu.org/hashicorp/aws",
        credentialRecipe: {
          id: "aws",
          authMode: "static_keys",
          secretPartition: "provider-credentials",
        },
        values: {
          AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
          AWS_SECRET_ACCESS_KEY: "synthetic-aws-secret-key-example",
        },
      },
      undefined,
      "tsub_usage_owner_2",
    );
    await controlStore.putConnection({
      ...awsConn.connection,
      status: "verified",
      updatedAt: new Date().toISOString(),
    });

    const unsupportedRes = await callUsageRoute({
      operations,
      store,
      connectionId: awsConn.connection.id,
      subject: "tsub_usage_owner_2",
    });
    expect(unsupportedRes!.status).toBe(200);
    const body = (await unsupportedRes!.json()) as { usage: { status: string } };
    expect(body.usage.status).toBe("unsupported");

    // Operator connection is never exposed through personal usage endpoint.
    await controlStore.putConnection({
      ...awsConn.connection,
      id: "conn_operator_1",
      scope: "operator",
      ownerAccountId: undefined,
    });
    const opRes = await callUsageRoute({
      operations,
      store,
      connectionId: "conn_operator_1",
      subject: "tsub_usage_owner_2",
    });
    expect(opRes!.status).toBe(404);
  });

  test("vault strips secret echoes and internal/SSRF manageUrls from driver usage summaries", async () => {
    const secretToken = "A".repeat(32);
    for (const unsafeUrl of [
      "javascript:alert(1)",
      "https://localhost/billing",
      "https://foo.localhost/billing",
      "https://metadata.google.internal/billing",
      "https://foo.local/billing",
      "https://foo.home.arpa/billing",
      "https://example.com./billing",
      "https://accounts/billing",
      "https://10.0.0.1/billing",
    ]) {
      const leakyDrivers: CredentialRecipeDriverRegistry = {
        ...REFERENCE_CREDENTIAL_RECIPE_DRIVERS,
        "takoform-v1/token": {
          evidenceIssuer: "takoform_v1",
          async readUsage() {
            return {
              status: "available",
              budgets: [
                {
                  asset: "USD",
                  remaining: "10.00",
                  held: secretToken,
                  spentIsEstimate: true,
                  label: `Plan with ${secretToken}`,
                },
              ],
              manageUrl: unsafeUrl,
              resumeUrl: `https://host.example/account/resume/${secretToken}.${"B".repeat(43)}`,
              reason: `token=${secretToken}`,
            };
          },
        },
      };
      const { operations, store, controlStore } = await buildUsageHarness({
        drivers: leakyDrivers,
      });
      const conn = await operations.createConnection(
        {
          ownerAccountId: "tsub_usage_vault_sanitize",
          scope: "personal",
          provider: "registry.opentofu.org/takos-inc/edge",
          credentialRecipe: {
            id: "takoform-v1",
            authMode: "token",
            secretPartition: "provider-credentials",
          },
          values: {
            TAKOFORM_ENDPOINT: "https://host.example",
            TAKOFORM_TOKEN: secretToken,
          },
        },
        undefined,
        "tsub_usage_vault_sanitize",
      );
      await controlStore.putConnection({
        ...conn.connection,
        status: "verified",
        updatedAt: new Date().toISOString(),
      });

      const res = await callUsageRoute({
        operations,
        store,
        connectionId: conn.connection.id,
        subject: "tsub_usage_vault_sanitize",
      });
      expect(res!.status).toBe(200);
      const raw = await res!.text();
      expect(raw).not.toContain(secretToken);
      const parsed = JSON.parse(raw) as {
        usage: {
          budgets?: { label?: string; remaining?: string; held?: string; spentIsEstimate?: boolean }[];
          manageUrl?: string;
          resumeUrl?: string;
          reason?: string;
        };
      };
      expect(parsed.usage.budgets?.[0]?.remaining).toBe("10.00");
      expect(parsed.usage.budgets?.[0]?.held).toBeUndefined();
      expect(parsed.usage.budgets?.[0]?.spentIsEstimate).toBeUndefined();
      expect(parsed.usage.budgets?.[0]?.label).toBeUndefined();
      expect(parsed.usage.manageUrl).toBeUndefined();
      expect(parsed.usage.resumeUrl).toBeUndefined();
      expect(parsed.usage.reason).toBeUndefined();
    }
  });

  test("enforces bounded per-subject and Accounts IP rate limits with 429 and Retry-After", async () => {
    const { operations, store } = await buildUsageHarness();
    const subject = "tsub_usage_ratelimit_burst";
    for (let i = 0; i < 60; i += 1) {
      const res = await callUsageRoute({
        operations,
        store,
        connectionId: "conn_missing",
        subject,
      });
      expect(res!.status).toBe(404);
    }
    const limited = await callUsageRoute({
      operations,
      store,
      connectionId: "conn_missing",
      subject,
    });
    expect(limited!.status).toBe(429);
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited!.headers.get("cache-control")).toBe("no-store");

    // Accounts service edge IP limiter enforces configurable budget on GET /api/v1/connections/:id/usage
    const accounts = await createEphemeralAccountsHandler({
      issuer: "http://127.0.0.1:8788",
      store: new InMemoryAccountsStore(),
      controlPlaneOperations: operations,
      rateLimiters: {
        connectionUsageMaxPerMinute: 2,
      },
    });
    const reqInit = {
      method: "GET",
      headers: { "cf-connecting-ip": "198.51.100.42" },
    };
    const r1 = await accounts(
      new Request("http://127.0.0.1:8788/api/v1/connections/conn_missing/usage", reqInit),
    );
    const r2 = await accounts(
      new Request("http://127.0.0.1:8788/api/v1/connections/conn_missing/usage", reqInit),
    );
    const r3 = await accounts(
      new Request("http://127.0.0.1:8788/api/v1/connections/conn_missing/usage", reqInit),
    );
    expect(r1.status).not.toBe(429);
    expect(r2.status).not.toBe(429);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
