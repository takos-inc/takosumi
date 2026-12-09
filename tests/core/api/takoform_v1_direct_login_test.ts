import { describe, expect, test } from "bun:test";
import {
  createTakoformV1DirectLoginService,
  createTakoformV1DirectLoginServiceFromEnv,
  parseTakoformV1PresetHosts,
  refreshTakoformV1ConnectionAllowanceIfNeeded,
  resolveTakoformV1EnvNamesForRecipe,
  TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
  TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
  TAKOFORM_V1_LOGIN_STATE_SECRET_ENV,
  TAKOFORM_V1_PRESET_HOSTS_ENV,
  validateTakoformV1Origin,
} from "../../../core/api/takoform_v1_direct_login.ts";
import { StaticSecretConnectionVault } from "../../../core/adapters/vault/mod.ts";
import { createTakosumiService } from "../../../core/bootstrap.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../providers/registry.ts";
import { handleAuthenticatedControlRoute } from "../../../accounts/service/src/control-routes.ts";
import type { ControlPlaneOperations } from "../../../accounts/service/src/control-operations.ts";
import { InMemoryAccountsStore } from "../../../accounts/service/src/store.ts";
import { InMemoryOpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../core/adapters/secret-store/memory.ts";

const TEST_SECRET = "takoform-v1-direct-login-test-secret-key-32bytes!";
const HOST_ORIGIN = "https://host.example";

function baseDiscovery() {
  return {
    api: "takoform.com/v1",
    baseUrl: `${HOST_ORIGIN}/v1`,
    name: "Example Takoform Host",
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
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Takoform v1 origin & preset validation", () => {
  test("accepts clean public HTTPS origins and rejects unsafe or malformed URLs", () => {
    expect(validateTakoformV1Origin("https://host.example")).toBe(
      "https://host.example",
    );
    expect(validateTakoformV1Origin("https://HOST.Example/")).toBe(
      "https://host.example",
    );

    const rejected = [
      "",
      "http://host.example",
      "https://localhost",
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://10.0.0.1",
      "https://[::1]",
      "https://user:pass@host.example",
      "https://host.example/v1",
      "https://host.example/?foo=bar",
      "https://host.example/#frag",
      "ftp://host.example",
      "not-a-url",
    ];
    for (const bad of rejected) {
      expect(() => validateTakoformV1Origin(bad)).toThrow();
    }
  });

  test("parseTakoformV1PresetHosts parses valid operator presets and fails closed on unsafe entries", () => {
    expect(parseTakoformV1PresetHosts(undefined)).toEqual([]);
    expect(parseTakoformV1PresetHosts("   ")).toEqual([]);
    expect(() => parseTakoformV1PresetHosts("not-json")).toThrow();
    expect(() => parseTakoformV1PresetHosts("{}")).toThrow();
    expect(() =>
      parseTakoformV1PresetHosts(
        JSON.stringify([
          { id: "bad-ssrf", label: "Local", endpoint: "https://127.0.0.1" },
        ]),
      ),
    ).toThrow();
    expect(() =>
      parseTakoformV1PresetHosts(
        JSON.stringify([
          { id: "bad-http", label: "HTTP", endpoint: "http://plain.example" },
        ]),
      ),
    ).toThrow();
    expect(() =>
      parseTakoformV1PresetHosts(
        JSON.stringify([
          {
            id: "bad-limit",
            label: "Bad Limit",
            endpoint: "https://good.example",
            defaultAllowanceLimit: "-5",
          },
        ]),
      ),
    ).toThrow();

    const presets = parseTakoformV1PresetHosts(
      JSON.stringify([
        {
          id: "host-free",
          label: "Example Host (Free tier)",
          labels: { ja: "Example Host（無料枠）", en: "Example Host (Free)" },
          endpoint: "https://api.host.example/",
          defaultAllowanceLimit: "1.50",
        },
      ]),
    );
    expect(presets).toEqual([
      {
        id: "host-free",
        label: "Example Host (Free tier)",
        labels: { ja: "Example Host（無料枠）", en: "Example Host (Free)" },
        endpoint: "https://api.host.example",
        defaultAllowanceLimit: "1.50",
      },
    ]);
  });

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
          defaultAllowanceLimit: "2.00",
          defaultAllowanceWindow: "utc-month",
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
        defaultAllowanceLimit: "2.00",
        defaultAllowanceWindow: "utc-month",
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
        defaultAllowanceLimit: "2.00",
        defaultAllowanceWindow: "utc-month",
        autoConnect: true,
        federatedAudience: "https://aud.host.example",
      },
    ]);
    // Public browser descriptor must never expose server-only autoConnect / federatedAudience settings.
    for (const preset of service.descriptor().presets) {
      expect("autoConnect" in preset).toBe(false);
      expect("federatedAudience" in preset).toBe(false);
    }
  });
});

describe("Takoform v1 Direct Login service", () => {
  test("seals pollSecret with AEAD bound to subject, appends userCode to verificationUrl, and reuses active standing allowance", async () => {
    const calls: { url: string; method: string; auth?: string; body?: unknown }[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? undefined;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, auth, body });

      expect(init?.redirect).toBe("manual");

      if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
        return jsonResponse({
          api: "takoform.com/v1",
          baseUrl: `${HOST_ORIGIN}/v1`,
          name: "Example Takoform Host",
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
          id: "login_abc123",
          pollSecret: "super-secret-poll-token-xyz",
          userCode: "ABCD-1234",
          verificationUrl: `${HOST_ORIGIN}/device/verify`,
          expiresAt: "2026-12-08T18:10:00.000Z",
          pollIntervalSeconds: 3,
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login/login_abc123/poll` && method === "POST") {
        expect(body).toEqual({ pollSecret: "super-secret-poll-token-xyz" });
        return jsonResponse({
          status: "approved",
          credential: {
            scheme: "Bearer",
            token: "tf_live_bearer_token_999",
          },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
        expect(auth).toBe("Bearer tf_live_bearer_token_999");
        return jsonResponse({
          items: [
            {
              id: "alw_existing_standing",
              method: "prepaid_credit",
              asset: "USD",
              status: "active",
              availableAmount: "1.50",
              windowSeconds: null,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const service = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: [
        {
          id: "preset-free",
          label: "Example Free",
          endpoint: HOST_ORIGIN,
          defaultAllowanceLimit: "1.50",
        },
      ],
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    const start = await service.start({
      subject: "tsub_alice",
      presetId: "preset-free",
      scope: "personal",
    });
    expect(start.state.startsWith("tf1l.")).toBe(true);
    expect(start.state).not.toContain("super-secret-poll-token-xyz");
    expect(start.userCode).toBe("ABCD-1234");
    expect(start.verificationUrl).toBe(
      `${HOST_ORIGIN}/device/verify?userCode=ABCD-1234`,
    );
    expect(start.pollIntervalSeconds).toBe(3);
    expect(start.hostName).toBe("Example Takoform Host");

    // Different caller subject MUST be rejected by AEAD AAD binding.
    await expect(
      service.poll({ subject: "tsub_bob", state: start.state }),
    ).rejects.toThrow();

    // Tampered state MUST be rejected.
    const tampered =
      start.state.slice(0, -1) + (start.state.endsWith("A") ? "B" : "A");
    await expect(
      service.poll({ subject: "tsub_alice", state: tampered }),
    ).rejects.toThrow();

    // Correct subject succeeds and reuses existing active standing allowance.
    const polled = await service.poll({
      subject: "tsub_alice",
      state: start.state,
    });
    expect(polled.status).toBe("approved");
    if (polled.status !== "approved") throw new Error("expected approved");
    expect(polled.allowanceId).toBe("alw_existing_standing");
    expect(polled.request.credentialRecipe).toEqual({
      id: TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
      authMode: TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
      secretPartition: "provider-credentials",
    });
    expect(polled.request.values).toEqual({
      TAKOFORM_ENDPOINT: HOST_ORIGIN,
      TAKOFORM_TOKEN: "tf_live_bearer_token_999",
      TAKOFORM_ALLOWANCE_ID: "alw_existing_standing",
    });
    // Should NOT have called POST /allowances since active standing allowance existed.
    expect(
      calls.some((c) => c.method === "POST" && c.url.endsWith("/allowances")),
    ).toBe(false);
  });

  test("creates a standing allowance with Idempotency-Key and handles HTTP 402 expiring-credit window fallback", async () => {
    const allowancePosts: { idempotencyKey: string | null; body: Record<string, unknown> }[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);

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
          id: "login_402",
          pollSecret: "poll_secret_402",
          userCode: "WXYZ-5678",
          verificationUrl: `${HOST_ORIGIN}/verify?userCode=WXYZ-5678`,
          expiresAt: "2026-12-08T18:10:00.000Z",
          pollIntervalSeconds: 2,
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login/login_402/poll` && method === "POST") {
        return jsonResponse({
          status: "approved",
          credential: { scheme: "Bearer", token: "tf_tok_402" },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
        return jsonResponse({ items: [] });
      }
      if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        allowancePosts.push({
          idempotencyKey: headers.get("idempotency-key"),
          body,
        });
        if (allowancePosts.length === 1) {
          return jsonResponse(
            { error: "expiring_credit_requires_window" },
            402,
          );
        }
        return jsonResponse({ id: "alw_windowed_123" }, 201);
      }
      if (url === `${HOST_ORIGIN}/v1/billing/summary` && method === "GET") {
        return jsonResponse({
          periodEnd: "2026-12-09T18:00:00.000Z",
        });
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

    const start = await service.start({
      subject: "tsub_alice",
      endpoint: HOST_ORIGIN,
      scope: "personal",
      allowanceLimit: "1.50",
    });
    // Preserved existing userCode query parameter without duplicating it.
    expect(start.verificationUrl).toBe(`${HOST_ORIGIN}/verify?userCode=WXYZ-5678`);

    const polled = await service.poll({
      subject: "tsub_alice",
      state: start.state,
    });
    expect(polled.status).toBe("approved");
    if (polled.status !== "approved") throw new Error("expected approved");
    expect(polled.allowanceId).toBe("alw_windowed_123");
    expect(polled.request.values?.TAKOFORM_ALLOWANCE_ID).toBe("alw_windowed_123");
    expect(allowancePosts).toHaveLength(2);
    expect(allowancePosts[0]!.body).toMatchObject({
      method: "prepaid_credit",
      asset: "USD",
      maxAmount: "1.50",
      windowSeconds: null,
      clientReference: "takosumi-direct-login",
    });
    expect(allowancePosts[1]!.body).toMatchObject({
      method: "prepaid_credit",
      asset: "USD",
      maxAmount: "1.50",
      windowSeconds: 86340,
      clientReference: "takosumi-direct-login",
    });
    expect(allowancePosts[0]!.idempotencyKey).toMatch(/^takosumi-dl-[0-9a-f-]+-s$/u);
    expect(allowancePosts[1]!.idempotencyKey).toMatch(/^takosumi-dl-[0-9a-f-]+-f$/u);
    expect(allowancePosts[0]!.idempotencyKey!.length).toBeLessThanOrEqual(50);
    expect(allowancePosts[1]!.idempotencyKey!.length).toBeLessThanOrEqual(50);
    expect(allowancePosts[0]!.idempotencyKey!.slice(0, -2)).toBe(
      allowancePosts[1]!.idempotencyKey!.slice(0, -2),
    );
  });

  test("creates a standing allowance directly for purchased credit and finite UTC-month window when preset configures defaultAllowanceWindow=utc-month", async () => {
    const standingBodies: Record<string, unknown>[] = [];
    const standingService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return jsonResponse({
            api: "takoform.com/v1",
            baseUrl: `${HOST_ORIGIN}/v1`,
            login: true,
            settlement: {
              paymentMethods: [
                {
                  method: "https://host.example/payment-methods/org-wallet/1.0.0",
                  asset: "USD",
                  billingModel: "prepaid",
                  autonomous: true,
                  supportsStanding: true,
                },
              ],
            },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login`) {
          return jsonResponse({
            status: "pending",
            id: "login_purchased",
            pollSecret: "secret_purchased",
            userCode: "PURC-1111",
            verificationUrl: `${HOST_ORIGIN}/verify`,
            expiresAt: "2026-12-08T18:10:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login/login_purchased/poll`) {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_purchased" },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active`) {
          return jsonResponse({ items: [] });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          standingBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse({ id: "alw_standing_purchased" }, 201);
        }
        throw new Error(`unexpected ${method} ${url}`);
      },
      now: () => Date.parse("2026-12-08T18:00:00.000Z"),
    });

    const startedStanding = await standingService.start({
      subject: "tsub_alice",
      endpoint: HOST_ORIGIN,
      scope: "personal",
      allowanceLimit: "5.00",
    });
    const polledStanding = await standingService.poll({
      subject: "tsub_alice",
      state: startedStanding.state,
    });
    expect(polledStanding.status).toBe("approved");
    if (polledStanding.status !== "approved") throw new Error("expected approved");
    expect(polledStanding.allowanceId).toBe("alw_standing_purchased");
    expect(standingBodies).toHaveLength(1);
    expect(standingBodies[0]).toMatchObject({
      method: "https://host.example/payment-methods/org-wallet/1.0.0",
      asset: "USD",
      maxAmount: "5.00",
      windowSeconds: null,
    });

    // Now verify `defaultAllowanceWindow: "utc-month"` skips windowSeconds: null
    // and computes UTC month-end window directly (even when /billing/summary is 404).
    const monthBodies: Record<string, unknown>[] = [];
    const nowUtcMs = Date.parse("2026-12-31T22:00:00.000Z"); // 2 hours before Jan 1 UTC
    const utcMonthService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: [
        {
          id: "free-monthly",
          label: "Free Monthly Host",
          endpoint: HOST_ORIGIN,
          defaultAllowanceLimit: "1.50",
          defaultAllowanceWindow: "utc-month",
        },
      ],
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return jsonResponse({
            api: "takoform.com/v1",
            baseUrl: `${HOST_ORIGIN}/v1`,
            login: true,
            settlement: {
              paymentMethods: [
                {
                  method: "https://host.example/payment-methods/org-wallet/1.0.0",
                  asset: "USD",
                  billingModel: "prepaid",
                  autonomous: true,
                  supportsStanding: true,
                },
              ],
            },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login`) {
          return jsonResponse({
            status: "pending",
            id: "login_monthly",
            pollSecret: "secret_monthly",
            userCode: "MONT-2222",
            verificationUrl: `${HOST_ORIGIN}/verify`,
            expiresAt: "2026-12-31T22:10:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login/login_monthly/poll`) {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_monthly" },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active`) {
          return jsonResponse({ items: [] });
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary`) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          monthBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse({ id: "alw_monthly_free" }, 201);
        }
        throw new Error(`unexpected ${method} ${url}`);
      },
      now: () => nowUtcMs,
    });

    const startedMonthly = await utcMonthService.start({
      subject: "tsub_alice",
      presetId: "free-monthly",
      scope: "personal",
    });
    const polledMonthly = await utcMonthService.poll({
      subject: "tsub_alice",
      state: startedMonthly.state,
    });
    expect(polledMonthly.status).toBe("approved");
    if (polledMonthly.status !== "approved") throw new Error("expected approved");
    expect(polledMonthly.allowanceId).toBe("alw_monthly_free");
    expect(monthBodies).toHaveLength(1);
    expect(monthBodies[0]).toMatchObject({
      method: "https://host.example/payment-methods/org-wallet/1.0.0",
      asset: "USD",
      maxAmount: "1.50",
      // 2 hours (7200s) minus 60s safety margin = 7140s
      windowSeconds: 7140,
    });
  });

  test("handles pending, denied, expired poll statuses and degrades gracefully when allowance creation fails", async () => {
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
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
        return jsonResponse({
          api: "takoform.com/v1",
          baseUrl: `${HOST_ORIGIN}/v1`,
          name: "Example Free Host",
          login: true,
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
        return jsonResponse({
          status: "approved",
          credential: { scheme: "Bearer", token: "tf_tok_route_1" },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const nowMs = Date.parse("2026-12-08T18:00:00.000Z");
    const directLogin = createTakoformV1DirectLoginServiceFromEnv({
      env: {
        [TAKOFORM_V1_LOGIN_STATE_SECRET_ENV]: TEST_SECRET,
        [TAKOFORM_V1_PRESET_HOSTS_ENV]: JSON.stringify([
          {
            id: "free-host",
            label: "Example Free Host",
            labels: { ja: "Example Free Host（無料枠）" },
            endpoint: HOST_ORIGIN,
            defaultAllowanceLimit: "1.50",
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

    const call = (path: string, method: string, body?: unknown) =>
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
      { presetId: "free-host" },
    );
    expect(startRes?.status).toBe(200);
    expect(startRes?.headers.get("cache-control")).toBe("no-store");
    const startJson = (await startRes!.json()) as {
      state: string;
      userCode: string;
      verificationUrl: string;
    };
    expect(startJson.userCode).toBe("ROUT-1111");
    expect(startJson.verificationUrl).toBe(
      `${HOST_ORIGIN}/verify?userCode=ROUT-1111`,
    );

    // 3. POST /api/v1/connections/takoform-v1/login/poll creates & tests connection
    const pollRes = await call(
      "/api/v1/connections/takoform-v1/login/poll",
      "POST",
      { state: startJson.state },
    );
    expect(pollRes?.status).toBe(200);
    expect(pollRes?.headers.get("cache-control")).toBe("no-store");
    const pollJson = (await pollRes!.json()) as {
      status: string;
      connection?: { id: string; provider: string; status: string };
    };
    expect(pollJson.status).toBe("approved");
    expect(pollJson.connection?.id).toBeTruthy();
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
            defaultAllowanceLimit: "1.50",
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

  test("[P1-7] enforces dotless SSRF, opaqueredirect, DecimalAmount grammar, loginId traversal, nonce Idempotency-Key, and 60s month-end skew buffer", async () => {
    // 1. Single-label (dotless) hostnames rejected
    for (const bad of [
      "https://intranet",
      "https://metadata",
      "https://redis",
      "https://localhost",
    ]) {
      expect(() => validateTakoformV1Origin(bad)).toThrow();
    }

    // 2. DecimalAmount grammar (leading zeros, >8 decimals, >26 int digits, 0 rejected)
    for (const badLimit of [
      "01.50",
      "00",
      "0",
      "0.00000000",
      "1.123456789",
      "9".repeat(27),
      "-1.50",
    ]) {
      expect(() =>
        parseTakoformV1PresetHosts(
          JSON.stringify([
            {
              id: "bad",
              label: "Bad",
              endpoint: HOST_ORIGIN,
              defaultAllowanceLimit: badLimit,
            },
          ]),
        ),
      ).toThrow();
    }
    expect(
      parseTakoformV1PresetHosts(
        JSON.stringify([
          {
            id: "good",
            label: "Good",
            endpoint: HOST_ORIGIN,
            defaultAllowanceLimit: "0.00000001",
          },
        ]),
      )[0]?.defaultAllowanceLimit,
    ).toBe("0.00000001");

    // 3. Rejects loginId === "." / ".." and opaqueredirect responses
    const traversalService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
          return jsonResponse(baseDiscovery());
        }
        return jsonResponse({
          id: "..",
          status: "pending",
          pollSecret: "secret_1",
          userCode: "TRAV-0001",
          verificationUrl: `${HOST_ORIGIN}/verify`,
          expiresAt: "2026-12-08T18:10:00.000Z",
        });
      },
      now: () => Date.parse("2026-12-08T18:00:00.000Z"),
    });
    await expect(
      traversalService.start({
        subject: "tsub_alice",
        scope: "personal",
        endpoint: HOST_ORIGIN,
      }),
    ).rejects.toThrow();

    const opaqueRedirectService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: async () =>
        ({
          ok: false,
          status: 0,
          type: "opaqueredirect",
          body: null,
          text: async () => "",
        }) as unknown as Response,
      now: () => Date.parse("2026-12-08T18:00:00.000Z"),
    });
    await expect(
      opaqueRedirectService.start({
        subject: "tsub_alice",
        scope: "personal",
        endpoint: HOST_ORIGIN,
      }),
    ).rejects.toThrow(/redirect/i);

    // 4. UTC month-end 60s skew buffer: when 90s remain before UTC month end,
    //    `remainingSeconds - 60 = 30 < 60` => skip finite allowance creation
    //    rather than eating into the 60s skew buffer.
    let allowancePostCount = 0;
    const nearMonthEndMs = Date.parse("2026-12-31T23:58:30.000Z"); // 90s left
    const nearEndService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: [
        {
          id: "monthly-free",
          label: "Monthly Free",
          endpoint: HOST_ORIGIN,
          defaultAllowanceLimit: "1.50",
          defaultAllowanceWindow: "utc-month",
        },
      ],
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
          return jsonResponse({
            id: "login_near_end",
            status: "pending",
            pollSecret: "poll_near_end",
            userCode: "END-0090",
            verificationUrl: `${HOST_ORIGIN}/verify`,
            expiresAt: "2027-01-01T00:08:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login/login_near_end/poll` && method === "POST") {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_tok_near_end" },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({ items: [] });
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary` && method === "GET") {
          return jsonResponse({ periodEnd: "2027-01-01T00:00:00.000Z" });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          allowancePostCount += 1;
          return jsonResponse({ id: "alw_should_not_create" });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
      now: () => nearMonthEndMs,
    });
    const nearEndStart = await nearEndService.start({
      subject: "tsub_alice",
      scope: "personal",
      presetId: "monthly-free",
    });
    const nearEndPoll = await nearEndService.poll({
      subject: "tsub_alice",
      state: nearEndStart.state,
    });
    expect(nearEndPoll.status).toBe("approved");
    if (nearEndPoll.status === "approved") {
      expect(nearEndPoll.allowanceId).toBeUndefined();
    }
    expect(allowancePostCount).toBe(0);

    // 5. Idempotency-Key derived from state.nonce (always <= 50 chars, independent of huge loginId)
    const seenKeys: string[] = [];
    const longLoginId = `login_${"x".repeat(120)}`;
    const keyService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
          return jsonResponse({
            id: longLoginId,
            status: "pending",
            pollSecret: "poll_key_1",
            userCode: "KEY-0001",
            verificationUrl: `${HOST_ORIGIN}/verify`,
            expiresAt: "2026-12-08T18:10:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login/${longLoginId}/poll` && method === "POST") {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_tok_key_1" },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({ items: [] });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          const headers = new Headers(init?.headers);
          seenKeys.push(headers.get("idempotency-key") ?? "");
          return jsonResponse({ id: "alw_key_1" });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
      now: () => Date.parse("2026-12-08T18:00:00.000Z"),
    });
    const keyStart = await keyService.start({
      subject: "tsub_alice",
      scope: "personal",
      endpoint: HOST_ORIGIN,
    });
    const keyPoll = await keyService.poll({
      subject: "tsub_alice",
      state: keyStart.state,
    });
    expect(keyPoll.status).toBe("approved");
    expect(seenKeys).toHaveLength(1);
    expect(seenKeys[0]!.length).toBeLessThanOrEqual(50);
    expect(seenKeys[0]!).toMatch(/^takosumi-dl-[0-9a-f-]+-s$/u);
  });

  test("[P1-3] utc-month allowanceWindow never steals a standing or broader/out-of-period finite allowance and reuses only a matching finite allowance", async () => {
    const fixedNowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const methodId = "prepaid_credit";

    // Case 1: Active standing allowance ($100) + broader finite allowance ($50) +
    // finite allowance expiring next year -> NONE may be stolen for utc-month ($1.5).
    const createdBodies: Array<Record<string, unknown>> = [];
    const noStealService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: [
        {
          id: "takoserver-free",
          label: "Takoserver (Free Tier)",
          endpoint: HOST_ORIGIN,
          defaultAllowanceLimit: "1.5",
          defaultAllowanceWindow: "utc-month",
        },
      ],
      now: () => fixedNowMs,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
          return jsonResponse({
            id: "login_p13_1",
            status: "pending",
            pollSecret: "poll_p13_1",
            userCode: "P13-0001",
            verificationUrl: `${HOST_ORIGIN}/verify`,
            expiresAt: "2026-12-09T12:10:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login/login_p13_1/poll` && method === "POST") {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_tok_p13_1" },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({
            items: [
              {
                id: "alw_standing_big",
                status: "active",
                method: methodId,
                asset: "USD",
                maxAmount: "100.00",
                availableAmount: "100.00",
                windowSeconds: null,
              },
              {
                id: "alw_finite_too_large",
                status: "active",
                method: methodId,
                asset: "USD",
                maxAmount: "50.00",
                availableAmount: "50.00",
                windowSeconds: 864000,
                windowExpiresAt: "2026-12-31T23:59:00.000Z",
              },
              {
                id: "alw_finite_past_period",
                status: "active",
                method: methodId,
                asset: "USD",
                maxAmount: "1.50",
                availableAmount: "1.50",
                windowSeconds: 5184000,
                windowExpiresAt: "2027-02-01T00:00:00.000Z",
              },
            ],
          });
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary` && method === "GET") {
          return jsonResponse({ periodEnd: "2027-01-01T00:00:00.000Z" });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          createdBodies.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
          return jsonResponse({ id: "alw_fresh_free_month" });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    });

    const start1 = await noStealService.start({
      subject: "tsub_alice",
      scope: "personal",
      presetId: "takoserver-free",
    });
    const poll1 = await noStealService.poll({
      subject: "tsub_alice",
      state: start1.state,
    });
    expect(poll1.status).toBe("approved");
    if (poll1.status === "approved") {
      expect(poll1.allowanceId).toBe("alw_fresh_free_month");
    }
    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]).toMatchObject({
      method: methodId,
      asset: "USD",
      maxAmount: "1.5",
    });
    expect(typeof createdBodies[0]?.windowSeconds).toBe("number");
    expect((createdBodies[0]?.windowSeconds as number) > 0).toBe(true);

    // Case 2: Compatible active finite allowance ($1.50 expiring inside current UTC month)
    // alongside a standing allowance -> reuses ONLY the compatible finite allowance without POSTing.
    let postCalls = 0;
    const reuseFiniteService = createTakoformV1DirectLoginService({
      stateSecret: TEST_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      presets: [
        {
          id: "takoserver-free",
          label: "Takoserver (Free Tier)",
          endpoint: HOST_ORIGIN,
          defaultAllowanceLimit: "1.5",
          defaultAllowanceWindow: "utc-month",
        },
      ],
      now: () => fixedNowMs,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
          return jsonResponse({
            id: "login_p13_2",
            status: "pending",
            pollSecret: "poll_p13_2",
            userCode: "P13-0002",
            verificationUrl: `${HOST_ORIGIN}/verify`,
            expiresAt: "2026-12-09T12:10:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/login/login_p13_2/poll` && method === "POST") {
          return jsonResponse({
            status: "approved",
            credential: { scheme: "Bearer", token: "tf_tok_p13_2" },
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({
            items: [
              {
                id: "alw_standing_ignored",
                status: "active",
                method: methodId,
                asset: "USD",
                maxAmount: "100.00",
                availableAmount: "100.00",
                windowSeconds: null,
              },
              {
                id: "alw_matching_month",
                status: "active",
                method: methodId,
                asset: "USD",
                maxAmount: "1.50",
                availableAmount: "1.25",
                windowSeconds: 1850000,
                windowExpiresAt: "2026-12-31T23:59:00.000Z",
              },
            ],
          });
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary` && method === "GET") {
          return jsonResponse({ periodEnd: "2027-01-01T00:00:00.000Z" });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          postCalls += 1;
          return jsonResponse({ id: "alw_unexpected" });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    });
    const start2 = await reuseFiniteService.start({
      subject: "tsub_alice",
      scope: "personal",
      presetId: "takoserver-free",
    });
    const poll2 = await reuseFiniteService.poll({
      subject: "tsub_alice",
      state: start2.state,
    });
    expect(poll2.status).toBe("approved");
    if (poll2.status === "approved") {
      expect(poll2.allowanceId).toBe("alw_matching_month");
    }
    expect(postCalls).toBe(0);
  });

  test("[P0] automatic TAKOFORM_ALLOWANCE_ID refresh handles fast-path, month rollover reuse, fresh Jan creation, fail-soft errors, and Vault persistence", async () => {
    const preset = {
      id: "takoserver-free",
      label: "Takoserver Free",
      endpoint: HOST_ORIGIN,
      defaultAllowanceLimit: "1.50",
      defaultAllowanceWindow: "utc-month" as const,
    };
    const envNames = {
      endpointEnvName: "TAKOFORM_ENDPOINT",
      tokenEnvName: "TAKOFORM_TOKEN",
      allowanceEnvName: "TAKOFORM_ALLOWANCE_ID",
    } as const;
    const decNowMs = Date.parse("2026-12-20T12:00:00.000Z");
    const janNowMs = Date.parse("2027-01-01T00:10:00.000Z");

    // 1. Fast path: active allowance with >= 5 min left and positive balance stays untouched.
    let fastPostCalls = 0;
    const fastRes = await refreshTakoformV1ConnectionAllowanceIfNeeded({
      ...envNames,
      env: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "tf_tok_live",
        TAKOFORM_ALLOWANCE_ID: "alw_dec_active",
      },
      presets: [preset],
      now: () => decNowMs,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/allowances/alw_dec_active` && method === "GET") {
          return jsonResponse({
            id: "alw_dec_active",
            status: "active",
            method: "prepaid_credit",
            asset: "USD",
            maxAmount: "1.50",
            availableAmount: "1.10",
            windowSeconds: 2678400,
            windowExpiresAt: "2026-12-31T23:59:00.000Z",
          });
        }
        if (method === "POST") fastPostCalls += 1;
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    });
    expect(fastRes.refreshed).toBe(false);
    expect(fastRes.reason).toBe("unchanged");
    expect(fastRes.allowanceId).toBe("alw_dec_active");
    expect(fastPostCalls).toBe(0);

    // 2. Month rollover (Jan 1) where Host auto-rollover already opened a Jan allowance -> reuses it!
    let reusePostCalls = 0;
    const reuseRes = await refreshTakoformV1ConnectionAllowanceIfNeeded({
      ...envNames,
      env: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "tf_tok_live",
        TAKOFORM_ALLOWANCE_ID: "alw_dec_expired",
      },
      presets: [preset],
      now: () => janNowMs,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/allowances/alw_dec_expired` && method === "GET") {
          return jsonResponse({
            id: "alw_dec_expired",
            status: "expired",
            method: "prepaid_credit",
            asset: "USD",
            maxAmount: "1.50",
            availableAmount: "0.00",
            windowSeconds: 2678400,
            windowExpiresAt: "2027-01-01T00:00:00.000Z",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({
            items: [
              {
                id: "alw_jan_existing",
                status: "active",
                method: "prepaid_credit",
                asset: "USD",
                maxAmount: "1.50",
                availableAmount: "1.50",
                windowSeconds: 2677000,
                windowExpiresAt: "2027-01-31T23:59:00.000Z",
              },
            ],
          });
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary` && method === "GET") {
          return jsonResponse({ periodEnd: "2027-02-01T00:00:00.000Z" });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          reusePostCalls += 1;
          return jsonResponse({ id: "alw_unexpected" });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    });
    expect(reuseRes.refreshed).toBe(true);
    expect(reuseRes.reason).toBe("refreshed");
    expect(reuseRes.allowanceId).toBe("alw_jan_existing");
    expect(reuseRes.env.TAKOFORM_ALLOWANCE_ID).toBe("alw_jan_existing");
    expect(reusePostCalls).toBe(0);

    // 3. Month rollover (Jan 1) where no Jan allowance exists yet -> creates fresh utc-month allowance
    // AND persists it onto the encrypted Connection in StaticSecretConnectionVault!
    const store = new InMemoryOpenTofuControlStore();
    const cryptoBoundary = new PartitionedSecretBoundaryCrypto({
      globalPassphrase: TEST_SECRET,
    });
    const nowIso = "2026-12-20T12:00:00.000Z";
    await store.putWorkspace({
      id: "ws_rollover",
      handle: "rollover",
      name: "rollover",
      type: "personal",
      ownerUserId: "tsub_rollover",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const recipeById = new Map(
      REFERENCE_CREDENTIAL_RECIPES.map((recipe) => [recipe.id, recipe]),
    );
    let currentClock = new Date("2026-12-20T12:00:00.000Z");
    let createdBodies: Record<string, unknown>[] = [];
    let currentAllowanceState: Record<string, Record<string, unknown>> = {
      alw_dec_old: {
        id: "alw_dec_old",
        status: "expired",
        method: "prepaid_credit",
        asset: "USD",
        maxAmount: "1.50",
        availableAmount: "0.00",
        windowSeconds: 2678400,
        windowExpiresAt: "2027-01-01T00:00:00.000Z",
      },
    };
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
        return jsonResponse({ ...baseDiscovery(), login: false });
      }
      const getMatch = /^https:\/\/host\.example\/v1\/allowances\/([^?]+)$/.exec(url);
      if (getMatch && method === "GET") {
        const found = currentAllowanceState[getMatch[1]!];
        return found ? jsonResponse(found) : jsonResponse({ error: "not_found" }, 404);
      }
      if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
        const items = Object.values(currentAllowanceState).filter(
          (item) => item.status === "active",
        );
        return jsonResponse({ items });
      }
      if (url === `${HOST_ORIGIN}/v1/billing/summary` && method === "GET") {
        return jsonResponse({ periodEnd: "2027-02-01T00:00:00.000Z" });
      }
      if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        createdBodies.push(body);
        const created = {
          id: "alw_jan_fresh",
          status: "active",
          method: body.method,
          asset: body.asset,
          maxAmount: body.maxAmount,
          availableAmount: body.maxAmount,
          windowSeconds: body.windowSeconds,
          windowExpiresAt: "2027-01-31T23:59:00.000Z",
        };
        currentAllowanceState[created.id] = created;
        return jsonResponse(created, 201);
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };
    const vault = new StaticSecretConnectionVault({
      store,
      crypto: cryptoBoundary,
      now: () => currentClock,
      fetch: mockFetch,
      credentialRecipeResolver: (id) => recipeById.get(id),
      bestEffortMaterialRefresher: async ({ connection, env, now, fetch }) => {
        const recipe = connection.credentialRecipe;
        if (!recipe || recipe.id !== TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID) {
          return undefined;
        }
        const names = resolveTakoformV1EnvNamesForRecipe(
          recipeById.get(recipe.id),
          recipe.authMode,
        );
        if (!names) return undefined;
        const result = await refreshTakoformV1ConnectionAllowanceIfNeeded({
          env,
          presets: [preset],
          ...names,
          allowCreateWhenMissing:
            recipe.authMode === TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
          fetchImpl: fetch,
          now: () => now.getTime(),
        });
        return result.refreshed ? result.env : undefined;
      },
    });
    const connection = await vault.register(
      {
        scope: "personal",
        ownerAccountId: "tsub_rollover",
        provider: "registry.opentofu.org/takos-inc/edge",
        credentialRecipe: {
          id: "takoform-v1",
          authMode: "direct_login",
          secretPartition: "provider-credentials",
        },
        displayName: "Takoserver Free",
        values: {
          TAKOFORM_ENDPOINT: HOST_ORIGIN,
          TAKOFORM_TOKEN: "tf_tok_persisted",
          TAKOFORM_ALLOWANCE_ID: "alw_dec_old",
        },
      },
      undefined,
      "tsub_rollover",
    );
    await vault.test(connection.id, undefined, "tsub_rollover");

    // Advance clock to Jan 1 and mint for a plan run -> auto-refreshes & persists!
    currentClock = new Date(janNowMs);
    const firstMint = await vault.mintForCapsuleProviderBindings(
      "ws_rollover",
      [
        {
          provider: "registry.opentofu.org/takos-inc/edge",
          connectionId: connection.id,
        },
      ],
      { phase: "plan" },
    );
    expect(firstMint.env.TAKOFORM_ALLOWANCE_ID).toBe("alw_jan_fresh");
    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]).toMatchObject({
      method: "prepaid_credit",
      asset: "USD",
      maxAmount: "1.50",
    });
    expect(typeof createdBodies[0]!.windowSeconds).toBe("number");
    expect((createdBodies[0]!.windowSeconds as number) > 0).toBe(true);

    // Second mint (apply) reads the persisted Jan allowance -> hits fast path, NO second POST!
    const secondMint = await vault.mintForCapsuleProviderBindings(
      "ws_rollover",
      [
        {
          provider: "registry.opentofu.org/takos-inc/edge",
          connectionId: connection.id,
        },
      ],
      { phase: "apply" },
    );
    expect(secondMint.env.TAKOFORM_ALLOWANCE_ID).toBe("alw_jan_fresh");
    expect(createdBodies).toHaveLength(1);

    // 4. Fail-soft on unreachable Host (network error) -> does not crash decryption or mint!
    const failSoftRes = await refreshTakoformV1ConnectionAllowanceIfNeeded({
      ...envNames,
      env: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "tf_tok_live",
        TAKOFORM_ALLOWANCE_ID: "alw_dec_old",
      },
      presets: [preset],
      now: () => janNowMs,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(failSoftRes.refreshed).toBe(false);
    expect(failSoftRes.reason).toBe("unreachable");
    expect(failSoftRes.env.TAKOFORM_ALLOWANCE_ID).toBe("alw_dec_old");

    // 5. [P1-1] Manual token connection WITHOUT TAKOFORM_ALLOWANCE_ID is left untouched
    // (zero Host calls, zero unexpected billing, zero envNames mutation), while a
    // direct_login connection with allowCreateWhenMissing=true creates a fresh allowance.
    let manualTokenFetchCalls = 0;
    const manualNoAllowanceRes = await refreshTakoformV1ConnectionAllowanceIfNeeded({
      ...envNames,
      env: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "tf_tok_manual",
      },
      presets: [preset],
      allowCreateWhenMissing: false,
      now: () => janNowMs,
      fetchImpl: async () => {
        manualTokenFetchCalls += 1;
        throw new Error("must not call Host for manual token without allowance");
      },
    });
    expect(manualNoAllowanceRes.refreshed).toBe(false);
    expect(manualNoAllowanceRes.reason).toBe("unchanged");
    expect(manualNoAllowanceRes.env).toEqual({
      TAKOFORM_ENDPOINT: HOST_ORIGIN,
      TAKOFORM_TOKEN: "tf_tok_manual",
    });
    expect(manualTokenFetchCalls).toBe(0);

    // Manual token connection that ALREADY has an expired TAKOFORM_ALLOWANCE_ID refreshes cleanly in-place.
    const manualWithExpiredRes = await refreshTakoformV1ConnectionAllowanceIfNeeded({
      ...envNames,
      env: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "tf_tok_manual_with_alw",
        TAKOFORM_ALLOWANCE_ID: "alw_dec_expired",
      },
      presets: [preset],
      allowCreateWhenMissing: false,
      now: () => janNowMs,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/allowances/alw_dec_expired` && method === "GET") {
          return jsonResponse({
            id: "alw_dec_expired",
            status: "expired",
            method: "prepaid_credit",
            asset: "USD",
            maxAmount: "1.50",
            availableAmount: "0.00",
          });
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary`) {
          return jsonResponse({ periodEnd: "2027-02-01T00:00:00.000Z" });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({
            items: [
              {
                id: "alw_jan_manual_reused",
                status: "active",
                method: "prepaid_credit",
                asset: "USD",
                maxAmount: "1.50",
                availableAmount: "1.50",
                windowSeconds: 2678400,
                windowExpiresAt: "2027-01-31T23:59:00.000Z",
              },
            ],
          });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    });
    expect(manualWithExpiredRes.refreshed).toBe(true);
    expect(manualWithExpiredRes.allowanceId).toBe("alw_jan_manual_reused");
    expect(Object.keys(manualWithExpiredRes.env).sort()).toEqual([
      "TAKOFORM_ALLOWANCE_ID",
      "TAKOFORM_ENDPOINT",
      "TAKOFORM_TOKEN",
    ]);

    // Direct login connection missing TAKOFORM_ALLOWANCE_ID recovers cleanly when allowCreateWhenMissing=true.
    const directMissingRes = await refreshTakoformV1ConnectionAllowanceIfNeeded({
      ...envNames,
      env: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "tf_tok_direct_missing",
      },
      presets: [preset],
      allowCreateWhenMissing: true,
      now: () => janNowMs,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === `${HOST_ORIGIN}/.well-known/takoform`) {
          return jsonResponse(baseDiscovery());
        }
        if (url === `${HOST_ORIGIN}/v1/billing/summary`) {
          return jsonResponse({ periodEnd: "2027-02-01T00:00:00.000Z" });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
          return jsonResponse({ items: [] });
        }
        if (url === `${HOST_ORIGIN}/v1/allowances` && method === "POST") {
          return jsonResponse({ id: "alw_recovered_dl", status: "active" }, 201);
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      },
    });
    expect(directMissingRes.refreshed).toBe(true);
    expect(directMissingRes.allowanceId).toBe("alw_recovered_dl");
    expect(directMissingRes.env.TAKOFORM_ALLOWANCE_ID).toBe("alw_recovered_dl");

    // 6. [P0-3] Concurrent revocation during allowance refresh MUST fail closed with
    // connectionVerificationRaceError instead of minting stale pre-revocation credentials,
    // AND D1-persisted scope="operator" connections MUST NEVER be passed to bestEffortMaterialRefresher.
    const raceStore = new InMemoryOpenTofuControlStore();
    await raceStore.putWorkspace({
      id: "ws_race",
      handle: "race",
      name: "race",
      type: "personal",
      ownerUserId: "tsub_race",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    let operatorRefresherCalls = 0;
    const raceVault = new StaticSecretConnectionVault({
      store: raceStore,
      crypto: cryptoBoundary,
      now: () => new Date(janNowMs),
      credentialRecipeResolver: (id) => recipeById.get(id),
      bestEffortMaterialRefresher: async ({ connection: target, env }) => {
        if (target.scope === "operator") {
          operatorRefresherCalls += 1;
          return { ...env, TAKOFORM_ALLOWANCE_ID: "alw_should_never_happen" };
        }
        // Simulate concurrent revocation mid-refresh before Vault commits CAS!
        await raceVault.revoke(target.id, undefined, "tsub_race");
        return { ...env, TAKOFORM_ALLOWANCE_ID: "alw_after_revocation" };
      },
    });
    const revokingConn = await raceVault.register(
      {
        scope: "personal",
        ownerAccountId: "tsub_race",
        provider: "registry.opentofu.org/takos-inc/edge",
        credentialRecipe: {
          id: "takoform-v1",
          authMode: "direct_login",
          secretPartition: "provider-credentials",
        },
        displayName: "Revoking Conn",
        values: {
          TAKOFORM_ENDPOINT: HOST_ORIGIN,
          TAKOFORM_TOKEN: "tf_tok_revoking",
          TAKOFORM_ALLOWANCE_ID: "alw_dec_old",
        },
      },
      undefined,
      "tsub_race",
    );
    await raceVault.test(revokingConn.id, undefined, "tsub_race");

    await expect(
      raceVault.mintForCapsuleProviderBindings(
        "ws_race",
        [
          {
            provider: "registry.opentofu.org/takos-inc/edge",
            connectionId: revokingConn.id,
          },
        ],
        { phase: "plan" },
      ),
    ).rejects.toThrow(/connection changed while credential verification was in progress/u);

    // Operator-scoped D1 connection is skipped by bestEffortMaterialRefresher completely.
    const operatorConn = await raceVault.register(
      {
        scope: "operator",
        provider: "registry.opentofu.org/takos-inc/edge",
        credentialRecipe: {
          id: "takoform-v1",
          authMode: "direct_login",
          secretPartition: "provider-credentials",
        },
        displayName: "Operator Conn",
        values: {
          TAKOFORM_ENDPOINT: HOST_ORIGIN,
          TAKOFORM_TOKEN: "tf_tok_operator",
          TAKOFORM_ALLOWANCE_ID: "alw_operator_fixed",
        },
      },
      undefined,
      null,
    );
    await raceVault.test(operatorConn.id, undefined, null);
    // Re-testing the now-verified D1-persisted scope="operator" connection enters
    // #renewProviderMaterial -> #applyBestEffortMaterialRefresh and MUST skip the refresher!
    const retest = await raceVault.test(operatorConn.id, undefined, null);
    expect(retest.status).toBe("verified");
    expect(operatorRefresherCalls).toBe(0);
    const persistedOperator = await raceStore.getConnection(operatorConn.id);
    expect(persistedOperator?.scope).toBe("operator");
    expect(persistedOperator?.status).toBe("verified");
  });
});
