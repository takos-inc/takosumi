// takos-secret-scan: synthetic - local unit tests with fake Takoform v1 responses only.
import { describe, expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract/connections";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../providers/credential-recipes.generated.ts";
import {
  mintTakoformV1Credentials,
  readTakoformV1Usage,
} from "../../providers/takoform-v1/usage.ts";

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
  test("discovers takoform.com/v1 and merges /billing/summary and /allowances?status=active Settlement schema", async () => {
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
            api: "takoform.com/v1",
            baseUrl: "https://edge.example.com/takoform/v1",
            manageUrl: "https://edge.example.com/billing",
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
          }, {
            headers: {
              "x-takoform-resume-url":
                `https://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
            },
          });
        }
        if (url === "https://edge.example.com/takoform/v1/allowances?status=active") {
          return Response.json({
            items: [
              {
                id: "alw_primary",
                status: "active",
                asset: "USD",
                maxAmount: "5.00",
                chargedAmount: "0.75",
                heldAmount: "0.50",
                availableAmount: "3.75",
                windowStartedAt: "2026-12-01T00:00:00Z",
                windowExpiresAt: "2026-12-31T23:59:59Z",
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
      "https://edge.example.com/takoform/v1/allowances?status=active",
    ]);
    expect(summary).toEqual({
      status: "available",
      asOf: NOW.toISOString(),
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2026-12-31T23:59:59.000Z",
      manageUrl: "https://edge.example.com/billing",
      resumeUrl: `https://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      budgets: [
        {
          asset: "USD",
          spent: "1.25",
          spentIsEstimate: true,
          held: "0.50",
          remaining: "3.75",
          limit: "5.00",
          activeAllowances: 1,
          periodStart: "2026-12-01T00:00:00.000Z",
          periodEnd: "2026-12-31T23:59:59.000Z",
        },
      ],
    });
    expect(JSON.stringify(summary)).not.toContain(fakeToken);
  });

  test("accepts the resume header only from successful same-origin JSON summaries with a strict signed cursor path", async () => {
    const valid = `https://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`;
    const read = (header: string | undefined, summaryResponse?: Response) =>
      readTakoformV1Usage({
        connection: fakeConnection(),
        values: {
          TAKOFORM_ENDPOINT: "https://edge.example.com",
          TAKOFORM_TOKEN: "synthetic-token",
        },
        files: [],
        now: () => NOW,
        staticEvidence,
        fetch: async (url) => {
          if (url.endsWith("/.well-known/takoform")) {
            return Response.json({
              api: "takoform.com/v1",
              baseUrl: "https://edge.example.com/takoform/v1",
            });
          }
          if (url.endsWith("/billing/summary")) {
            return summaryResponse ?? Response.json(
              { currencies: [{ asset: "USD", availableBalance: "4.00" }] },
              { headers: header ? { "x-takoform-resume-url": header } : undefined },
            );
          }
          return Response.json({ items: [] });
        },
      });

    expect((await read(valid)).resumeUrl).toBe(valid);
    const shortestCursor = `https://edge.example.com/account/resume/A.${"B".repeat(43)}`;
    expect((await read(shortestCursor)).resumeUrl).toBe(shortestCursor);
    const longestCursor =
      `https://edge.example.com/account/resume/${"A".repeat(160)}.${"B".repeat(43)}`;
    expect((await read(longestCursor)).resumeUrl).toBe(longestCursor);
    for (const invalid of [
      `https://other.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      `https://10.0.0.1/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      `https://127.0.0.1/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      `http://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      `https://edge.example.com:443/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      `https://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}?next=/`,
      `https://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}#fragment`,
      `https://user@edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}`,
      valid.replace("/account/resume/", "/account /resume/"),
      `https://edge.example.com/account/resume/${"A".repeat(161)}.${"B".repeat(43)}`,
      valid.slice(0, -1),
      `https://edge.example.com/account/resume/${"A".repeat(32)}.${"B".repeat(43)}/extra`,
    ]) {
      expect((await read(invalid)).resumeUrl, invalid).toBeUndefined();
    }

    const duplicateHeaders = new Headers();
    duplicateHeaders.append("x-takoform-resume-url", valid);
    duplicateHeaders.append("x-takoform-resume-url", valid);
    const duplicated = await read(undefined, Response.json(
      { currencies: [{ asset: "USD", availableBalance: "4.00" }] },
      { headers: duplicateHeaders },
    ));
    expect(duplicated.resumeUrl).toBeUndefined();

    const failed = await read(undefined, new Response(
      JSON.stringify({ currencies: [{ asset: "USD", availableBalance: "4.00" }] }),
      { status: 503, headers: { "content-type": "application/json", "x-takoform-resume-url": valid } },
    ));
    expect(failed.resumeUrl).toBeUndefined();
  });

  test("falls back to /allowances?status=active canonical Settlement fields when /billing/summary is 404", async () => {
    const summary = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url === "https://edge.example.com/.well-known/takoform") {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://edge.example.com/takoform/v1",
          });
        }
        if (url === "https://edge.example.com/takoform/v1/billing/summary") {
          return new Response("not found", { status: 404 });
        }
        if (url === "https://edge.example.com/takoform/v1/allowances?status=active") {
          return Response.json({
            items: [
              {
                id: "alw_only",
                status: "active",
                asset: "USD",
                maxAmount: "10.00",
                chargedAmount: 1e-7,
                heldAmount: "0.00000000",
                availableAmount: "9.9999999",
                windowStartedAt: "2026-12-01T00:00:00Z",
                windowExpiresAt: "2026-12-31T00:00:00Z",
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(summary).toEqual({
      status: "available",
      asOf: NOW.toISOString(),
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2026-12-31T00:00:00.000Z",
      budgets: [
        {
          asset: "USD",
          spent: "0.0000001",
          held: "0.00000000",
          remaining: "9.9999999",
          limit: "10.00",
          activeAllowances: 1,
          periodStart: "2026-12-01T00:00:00.000Z",
          periodEnd: "2026-12-31T00:00:00.000Z",
        },
      ],
    });
  });

  test("keeps summary totals separate from incomplete, mixed and multiple allowance details", async () => {
    const read = (summaryBody: unknown | undefined, allowanceBody: unknown) =>
      readTakoformV1Usage({
        connection: fakeConnection(),
        values: {
          TAKOFORM_ENDPOINT: "https://edge.example.com",
          TAKOFORM_TOKEN: "synthetic-token",
          TAKOFORM_ALLOWANCE_ID: "alw_primary",
        },
        files: [],
        now: () => NOW,
        staticEvidence,
        fetch: async (url) => {
          if (url.endsWith("/.well-known/takoform")) {
            return Response.json({
              api: "takoform.com/v1",
              baseUrl: "https://edge.example.com/takoform/v1",
            });
          }
          if (url.endsWith("/billing/summary")) {
            return summaryBody === undefined
              ? new Response(null, { status: 404 })
              : Response.json(summaryBody);
          }
          return Response.json(allowanceBody);
        },
      });
    const summaryCurrency = {
      asset: "USD",
      estimatedSpend: "0.00194053",
      availableBalance: "9.95448015",
      activeAllowances: 1,
    };
    const primary = {
      id: "alw_primary",
      status: "active",
      asset: "USD",
      maxAmount: "10.00000000",
      chargedAmount: "0.00194053",
      heldAmount: "0.04357932",
      availableAmount: "9.95448015",
      windowStartedAt: "2026-11-01T00:00:00Z",
    };

    const singleDistinctPeriod = await read(
      {
        periodStart: "2026-12-01T00:00:00Z",
        periodEnd: "2027-01-01T00:00:00Z",
        currencies: [summaryCurrency],
      },
      { items: [primary] },
    );
    expect(singleDistinctPeriod.periodStart).toBe("2026-12-01T00:00:00.000Z");
    expect(singleDistinctPeriod.periodEnd).toBe("2027-01-01T00:00:00.000Z");
    expect(singleDistinctPeriod.budgets?.[0]?.periodStart).toBe("2026-11-01T00:00:00.000Z");

    const multiple = await read(
      { currencies: [{ ...summaryCurrency, activeAllowances: 2 }] },
      { items: [primary, { ...primary, id: "alw_other", maxAmount: "1" }] },
    );
    expect(multiple.budgets).toEqual([{
      asset: "USD",
      spent: "0.00194053",
      spentIsEstimate: true,
      remaining: "9.95448015",
      activeAllowances: 2,
    }]);

    const partial = await read(
      { currencies: [summaryCurrency] },
      { items: [primary], nextCursor: "more" },
    );
    expect(partial.budgets).toEqual([{
      asset: "USD",
      spent: "0.00194053",
      spentIsEstimate: true,
      remaining: "9.95448015",
      activeAllowances: 1,
    }]);

    const mismatchedId = await read(
      { currencies: [summaryCurrency] },
      { items: [{ ...primary, id: "alw_not_selected" }] },
    );
    expect(mismatchedId.budgets).toEqual(partial.budgets);

    const missingAsset = await read(
      { currencies: [summaryCurrency] },
      { items: [{ ...primary, asset: undefined }] },
    );
    expect(missingAsset.budgets).toEqual(partial.budgets);

    const otherAsset = await read(
      { currencies: [summaryCurrency] },
      { items: [{ ...primary, asset: "EUR" }] },
    );
    expect(otherAsset.budgets).toEqual([
      {
        asset: "USD",
        spent: "0.00194053",
        spentIsEstimate: true,
        remaining: "9.95448015",
        activeAllowances: 1,
      },
      {
        asset: "EUR",
        spent: "0.00194053",
        held: "0.04357932",
        remaining: "9.95448015",
        limit: "10.00000000",
        activeAllowances: 1,
        periodStart: "2026-11-01T00:00:00.000Z",
      },
    ]);

    const withoutSummary = await read(undefined, {
      items: [primary, { ...primary, id: "alw_other" }],
    });
    expect(withoutSummary.budgets).toEqual([{ asset: "USD", activeAllowances: 2 }]);
  });

  test("returns unsupported when host has no Settlement (404 / 501) or empty budgets", async () => {
    const noSettle = await readTakoformV1Usage({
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
            api: "takoform.com/v1",
            baseUrl: "https://nosettle.example.com/v1",
          });
        }
        return new Response("Not Implemented", { status: 501 });
      },
    });
    expect(noSettle).toEqual({
      status: "unsupported",
      asOf: NOW.toISOString(),
    });

    const emptyBudgets = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://empty.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url.endsWith("/.well-known/takoform")) {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://empty.example.com/v1",
            manageUrl: "https://empty.example.com/billing",
          });
        }
        if (url.endsWith("/billing/summary")) {
          return Response.json({ currencies: [] });
        }
        return Response.json({ items: [] });
      },
    });
    expect(emptyBudgets).toEqual({
      status: "unsupported",
      asOf: NOW.toISOString(),
      manageUrl: "https://empty.example.com/billing",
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
            api: "takoform.com/v1",
            baseUrl: "https://edge.example.com/v1",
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

  test("rejects internal, dotless, trailing-dot, private, loopback, and non-HTTPS endpoints before any fetch", async () => {
    let fetchCalls = 0;
    for (const badEndpoint of [
      "https://localhost",
      "https://foo.localhost",
      "https://metadata.google.internal",
      "https://foo.local",
      "https://foo.home.arpa",
      "https://example.com.",
      "https://accounts",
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

  test("rejects discovery missing api=takoform.com/v1, query/hash baseUrl, redirects/opaqueredirect, and internal manageUrl", async () => {
    // Missing api discriminator
    const badApi = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () =>
        Response.json({
          baseUrl: "https://edge.example.com/v1",
        }),
    });
    expect(badApi.status).toBe("unavailable");

    // baseUrl with query or hash
    for (const badBaseUrl of [
      "https://edge.example.com/v1?evil=1",
      "https://edge.example.com/v1#frag",
    ]) {
      const res = await readTakoformV1Usage({
        connection: fakeConnection(),
        values: {
          TAKOFORM_ENDPOINT: "https://edge.example.com",
          TAKOFORM_TOKEN: "synthetic-token",
        },
        files: [],
        now: () => NOW,
        staticEvidence,
        fetch: async () =>
          Response.json({
            api: "takoform.com/v1",
            baseUrl: badBaseUrl,
          }),
      });
      expect(res.status).toBe("unavailable");
    }

    // 302 redirect and opaqueredirect
    const redirectRes = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data" },
        }),
    });
    expect(redirectRes.status).toBe("unavailable");

    const opaqueRedirectRes = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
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
    expect(opaqueRedirectRes.status).toBe("unavailable");

    // Internal manageUrl is stripped while valid budgets remain available
    const strippedManage = await readTakoformV1Usage({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://edge.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url.endsWith("/.well-known/takoform")) {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://edge.example.com/v1",
            manageUrl: "https://metadata.google.internal/billing",
          });
        }
        if (url.endsWith("/billing/summary")) {
          return Response.json({
            manageUrl: "https://foo.localhost/billing",
            currencies: [{ asset: "USD", availableBalance: "4.00" }],
          });
        }
        return Response.json({ items: [] });
      },
    });
    expect(strippedManage.status).toBe("available");
    expect(strippedManage.manageUrl).toBeUndefined();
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

describe("Takoform v1 dynamic allowance minting", () => {
  test("injects active allowance ID when settlement is advertised and none is stored", async () => {
    const requested: string[] = [];
    const minted = await mintTakoformV1Credentials({
      connection: fakeConnection({
        envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"],
      }),
      values: {
        TAKOFORM_ENDPOINT: "https://api.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url, init) => {
        requested.push(url);
        if (url === "https://api.example.com/.well-known/takoform") {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://api.example.com/takoform/v1",
            settlement: { publicOfferings: false },
          });
        }
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-token");
        if (url === "https://api.example.com/takoform/v1/allowances?status=active") {
          return Response.json({
            items: [
              { id: "alw_closed", status: "closed", asset: "USD" },
              { id: "alw_active_01", status: "active", asset: "USD" },
            ],
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    expect(requested).toEqual([
      "https://api.example.com/.well-known/takoform",
      "https://api.example.com/takoform/v1/allowances?status=active",
    ]);
    expect(minted.env).toEqual({
      TAKOFORM_ENDPOINT: "https://api.example.com",
      TAKOFORM_TOKEN: "synthetic-token",
      TAKOFORM_ALLOWANCE_ID: "alw_active_01",
    });
  });

  test("never guesses a billing source from ambiguous, partial or display-normalized allowances", async () => {
    const allowance = { id: "alw_one", status: "active", availableAmount: "0.00000001" };
    const second = { ...allowance, id: "alw_two" };
    const select = async (payload: unknown) => {
      const result = await mintTakoformV1Credentials({
        connection: fakeConnection({ envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"] }),
        values: { TAKOFORM_ENDPOINT: "https://api.example.com", TAKOFORM_TOKEN: "synthetic-token" },
        files: [], now: () => NOW, staticEvidence,
        fetch: async (url) => Response.json(url.endsWith("/.well-known/takoform") ? {
          api: "takoform.com/v1", baseUrl: "https://api.example.com/takoform/v1",
          settlement: { publicOfferings: false },
        } : payload),
      });
      return result.env.TAKOFORM_ALLOWANCE_ID;
    };
    expect(await select({ items: [allowance], nextCursor: null })).toBe("alw_one");
    for (const payload of [
      { items: [allowance, second] },
      { items: [second, allowance] },
      { items: [allowance, null] },
      { items: [allowance], nextCursor: "page2" },
      { items: [allowance, { id: "missing_status" }] },
      { items: [{ ...allowance, id: " alw_one" }] },
      { items: [{ ...allowance, id: "a".repeat(129) }] },
      { items: [{ ...allowance, id: "alw_\u0000one" }] },
      { items: [{ ...allowance, availableAmount: "0.00000000" }] },
      { items: [{ ...allowance, stoppedAt: NOW.toISOString() }] },
      { items: [{ ...allowance, windowSeconds: 600 }] },
      { items: [{ ...allowance, windowExpiresAt: NOW.toISOString() }] },
    ]) {
      expect(await select(payload)).toBeUndefined();
    }
  });

  test("preserves existing allowance ID without issuing remote requests", async () => {
    let calls = 0;
    const minted = await mintTakoformV1Credentials({
      connection: fakeConnection(),
      values: {
        TAKOFORM_ENDPOINT: "https://api.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
        TAKOFORM_ALLOWANCE_ID: "alw_pinned",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () => {
        calls += 1;
        return new Response(null, { status: 500 });
      },
    });
    expect(calls).toBe(0);
    expect(minted.env.TAKOFORM_ALLOWANCE_ID).toBe("alw_pinned");
  });

  test("fails soft when host omits settlement, returns no active allowance, or errors", async () => {
    const noSettlement = await mintTakoformV1Credentials({
      connection: fakeConnection({ envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"] }),
      values: {
        TAKOFORM_ENDPOINT: "https://api.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url.endsWith("/.well-known/takoform")) {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://api.example.com/takoform/v1",
          });
        }
        throw new Error("should not query allowances without settlement");
      },
    });
    expect(noSettlement.env.TAKOFORM_ALLOWANCE_ID).toBeUndefined();

    const emptyAllowances = await mintTakoformV1Credentials({
      connection: fakeConnection({ envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"] }),
      values: {
        TAKOFORM_ENDPOINT: "https://api.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async (url) => {
        if (url.endsWith("/.well-known/takoform")) {
          return Response.json({
            api: "takoform.com/v1",
            baseUrl: "https://api.example.com/takoform/v1",
            settlement: { publicOfferings: false },
          });
        }
        return Response.json({ items: [] });
      },
    });
    expect(emptyAllowances.env.TAKOFORM_ALLOWANCE_ID).toBeUndefined();

    const networkErr = await mintTakoformV1Credentials({
      connection: fakeConnection({ envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_TOKEN"] }),
      values: {
        TAKOFORM_ENDPOINT: "https://api.example.com",
        TAKOFORM_TOKEN: "synthetic-token",
      },
      files: [],
      now: () => NOW,
      staticEvidence,
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect(networkErr.env.TAKOFORM_ALLOWANCE_ID).toBeUndefined();
  });
});
