import { expect, test } from "bun:test";
import { listOpenInstallAttempts } from "../../../accounts/service/src/control/install-plans.ts";
import { InMemoryAccountsStore } from "../../../accounts/service/src/store.ts";
import { StaticSecretConnectionVault } from "../../../core/adapters/vault/mod.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../core/adapters/secret-store/memory.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../providers/registry.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { createWorkerServiceApp } from "../../../worker/src/worker_service.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";

test("a fresh hosted catalog retains the operator before customer enrollment and reports the payment step", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const endpoint = "https://example-host.test";
  const globalPassphrase = "synthetic-integration-passphrase-".repeat(2);
  const account = "tsub_fixture";
  const requests: Request[] = [];
  const env = {
    TAKOSUMI_CONTROL_DB: db,
    TAKOSUMI_DEPLOY_CONTROL_TOKEN: "control-test-only",
    TAKOSUMI_ENVIRONMENT: "test",
    TAKOSUMI_DEV_MODE: "1",
    TAKOSUMI_SECRET_STORE_PASSPHRASE: globalPassphrase,
    TAKOSUMI_TAKOFORM_RUNNER_MODE: "required",
    TAKOSUMI_TAKOFORM_RUNNER_IMAGE: "ghcr.io/takos-inc/takosumi-runner@sha256:" + "a".repeat(64),
    TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS: JSON.stringify([
      { id: "host-staging", label: "Takoserver", endpoint, autoConnect: true },
    ]),
    TAKOSUMI_EXECUTION_HOST: {
      async fetch(request: Request) {
        requests.push(request);
        return Response.json({ status: "payment_method_required" }, { status: 402 });
      },
    },
  } as unknown as CloudflareWorkerEnv;
  const { operations } = await createWorkerServiceApp(env, "takosumi-api", { operatorInstallConfigs: [] });
  const issuer = new InMemoryAccountsStore();
  const read = async (subject: string) => {
    const url = new URL("https://app.example.test/api/v1/install-plans?open=1&runnerProfiles=1");
    const response = await listOpenInstallAttempts({
      operations, store: issuer, url, request: new Request(url), session: { subject, credential: "session" },
    }, undefined);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("fixture-host-credential");
    return JSON.parse(text);
  };
  const initial = await read(account);
  expect(initial.runnerProfileIds).toEqual(["opentofu-default"]);
  expect(initial.operatorRunnerProfileIds).toEqual(initial.runnerProfileIds);
  expect(initial.runnerConnectionNames).toEqual({ "opentofu-default": "Takoserver" });
  expect(initial.runnerExecutionReviews).toEqual({ "opentofu-default": { status: "connection_required" } });
  expect(requests).toHaveLength(0);

  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const vault = new StaticSecretConnectionVault({
    store, newId: () => "conn_test",
    crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase }),
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find((recipe) => recipe.id === id),
  });
  const registered = await vault.register({
    scope: "personal", provider: "registry.opentofu.org/takos-inc/edge",
    credentialRecipe: { id: "takoform-v1", authMode: "token", secretPartition: "provider-credentials" },
    values: { TAKOFORM_ENDPOINT: endpoint, TAKOFORM_TOKEN: "fixture-host-credential" },
  }, undefined, account);
  await store.putConnection({ ...registered, status: "verified", verifiedAt: new Date().toISOString(),
    scopeHints: { providerSettings: { endpoint, presetId: "host-staging" } } });
  expect((await read(account)).runnerExecutionReviews).toEqual({
    "opentofu-default": { status: "payment_method_required" },
  });
  expect((await read("different")).runnerExecutionReviews).toEqual({
    "opentofu-default": { status: "connection_required" },
  });
  expect(requests.map((r) => [r.method, r.url])).toEqual([["GET", "https://execution.internal/v1/compute/review"]]);
  expect(requests[0]!.headers.get("authorization")).toBe("Bearer fixture-host-credential");
});
