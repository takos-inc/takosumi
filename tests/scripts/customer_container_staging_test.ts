import { expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { validateCloudflareContainerConnection } from "../../providers/cloudflare/container-launch.ts";
import { assertCustomerAccountVersion, assertCustomerCodeOnlyVersion, assertCustomerStagingImage, customerRestoreScope, customerStagingAccountPair, customerStagingPin, customerStagingWorkers, hasNoCustomerWorkerRoutes, runCustomerStaging, verifiedAccountPair } from "../../scripts/customer-container-staging.ts";

const accountId = "b".repeat(32);
const connection: ProviderConnection = {
  id: "conn_personal", scope: "personal", status: "verified", ownerAccountId: "user_owner",
  provider: "cloudflare/cloudflare", providerSource: "registry.opentofu.org/cloudflare/cloudflare",
  materialization: "secret", envNames: ["CLOUDFLARE_API_TOKEN"], displayName: "Cloudflare",
  createdAt: "2026-11-27T00:00:00Z", updatedAt: "2026-11-27T00:00:00Z", verifiedAt: "2026-11-27T00:00:00Z",
  credentialVerification: { kind: "takosumi.credential-verification@v1",
    verifierId: "account-workers-subdomain", capabilities: ["cloudflare.account-workers-subdomain.v1"] },
  scopeHints: { providerSettings: { accountId, workersSubdomain: "test" },
    moduleInputDefaults: { cloudflare_account_id: accountId, cloudflare_workers_subdomain: "test" } },
};

async function profile() {
  const target = { connectionId: connection.id, ownerAccountId: connection.ownerAccountId,
    workspaceId: "ws_customer", imageDigest: "sha256:" + "8".repeat(64), executorId: "customer.cloudflare" };
  const revision = await stableJsonDigest(connection);
  return { kind: "cloudflare", launchAuthority: "private-container-host-v1", ...target, accountId,
    profileId: "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7),
    imageName: "runner", instance: "standard-1", serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST",
    label: "Cloudflare Containers" };
}

test("staging private authority only sees Control and the host has no credential, database, or public URL", async () => {
  const p = await customerStagingPin(await profile(), accountId, connection);
  expect(validateCloudflareContainerConnection(connection, accountId)).toEqual({ ok: false, reason: "deployment_only_connection" });
  const database = "33333333-2222-4444-9999-111111111111";
  const { authority, host } = customerStagingWorkers(p, database);
  expect(authority.d1_databases).toEqual([{ binding: "TAKOSUMI_CONTROL_DB", database_id: database }]);
  expect(JSON.parse(authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER)).toEqual(p);
  expect(host.services).toEqual([{ binding: "CUSTOMER_RUNNER_OWNER", service: authority.name }]);
  expect(host.containers[0]?.images.runner.image).toBe("registry.cloudflare.com/" + accountId +
    "/takoserver-staging-runner@" + p.imageDigest);
  for (const config of [host, authority]) {
    expect(config.name).toEndWith("-staging");
    expect(config).toMatchObject({ workers_dev: false, preview_urls: false });
    expect(config).not.toHaveProperty("routes");
    expect(config).not.toHaveProperty("triggers");
    expect(JSON.stringify(config)).not.toContain("CLOUDFLARE_API_TOKEN");
  }
  expect(JSON.stringify(host)).not.toContain(database);
  expect(JSON.stringify(host)).not.toContain(connection.id);
  expect(JSON.stringify(host)).not.toContain(p.ownerAccountId);
  expect(() => customerStagingWorkers(p, "not-a-database")).toThrow("scope");
});

test("no other account, app host, connection revision, workspace, or endpoint can borrow a pin", async () => {
  const pin = await profile();
  for (const patch of [
    { profileId: "oci-" + "0".repeat(64) }, { accountId: "c".repeat(32) }, { connectionId: "other" },
    { ownerAccountId: "other" }, { workspaceId: "other" }, { imageName: "other" }, { instance: "lite" },
    { remoteOrigin: "https://untrusted.example" }, { serviceBindingName: "HOSTED" },
    { launchAuthority: undefined }, { imageDigest: "sha256:" + "9".repeat(64) },
  ]) await expect(customerStagingPin({ ...pin, ...patch }, accountId, connection)).rejects.toThrow("customer_staging_");
  for (const change of [{ updatedAt: "2026-11-27T00:00:01Z" }, { verifiedAt: undefined }, { status: "revoked" as const }]) {
    await expect(customerStagingPin(pin, accountId, { ...connection, ...change } as ProviderConnection))
      .rejects.toThrow("customer_staging_");
  }
  await expect(customerStagingPin(pin, "c".repeat(32), connection)).rejects.toThrow("customer_staging_");
});

test("a private Worker has explicit null or empty routes, never missing or ambiguous inventory", () => {
  expect(hasNoCustomerWorkerRoutes({ routes: null })).toBe(true);
  expect(hasNoCustomerWorkerRoutes({ routes: [] })).toBe(true);
  for (const script of [{}, { routes: undefined }, { routes: {} }, { routes: "" },
    { routes: [{ pattern: "unexpected.example/*" }] }]) {
    expect(hasNoCustomerWorkerRoutes(script)).toBe(false);
  }
});

test("private staging deploy has no production mode or anonymous create", async () => {
  for (const args of [["production"], ["host", "--pin", "/unread"], ["authority", "--pin", "relative"],
    ["plan", "--pin", "/unread", "--production"], ["host", "--pin", "/unread", "--confirmation", "x", "--reviewer", "yes"]]) {
    await expect(runCustomerStaging(args)).rejects.toThrow("arguments");
  }
});

test("an attached customer image survives a Compute upgrade only on code refresh", async () => {
  const p = await customerStagingPin(await profile(), accountId, connection);
  const pair = await customerStagingAccountPair(p, connection);
  const runner = "registry.cloudflare.com/" + accountId + "/takoserver-staging-runner@";
  const digest = "sha256:" + "7".repeat(64);
  const compute = (value: string, selected = value) => ({
    bindings: [
      { name: "COMPUTE_IMAGE_DIGEST", type: "plain_text", text: value },
      { name: "COMPUTE_IMAGE_NAME", type: "plain_text", text: "runner" },
    ],
    runtime: { containers: [{ images: { runner: runner + selected } }] },
  });
  const bound = (pins: unknown) => [
    { name: "TAKOSUMI_CUSTOMER_RUNNERS", type: "plain_text", text: JSON.stringify(pins) },
    { name: "CUSTOMER_RUNNER_CLOUD_HOST", type: "service", environment: "production",
      service: "takosumi-customer-container-staging" },
  ];
  const attached = { web: bound(pair), owner: JSON.stringify(pair) };
  assertCustomerStagingImage(compute(p.imageDigest), accountId, p);
  assertCustomerStagingImage(compute(digest), accountId, p, attached);
  assertCustomerStagingImage(compute(digest), accountId, p, { web: bound([p]), owner: JSON.stringify(p) });
  expect(() => assertCustomerStagingImage(compute(digest), accountId, p)).toThrow("image");
  expect(() => assertCustomerStagingImage(compute(digest, p.imageDigest), accountId, p, attached)).toThrow("image");
  expect(() => assertCustomerStagingImage(compute(digest), "d".repeat(32), p, attached)).toThrow("compute_pin");
  expect(() => assertCustomerStagingImage(compute("latest"), accountId, p, attached)).toThrow("compute_pin");
  for (const altered of [
    { ...attached, web: bound([p]) },
    { ...attached, web: bound([{ ...p, imageDigest: digest }, pair[1]]) },
    { ...attached, web: [attached.web[0]!, { ...attached.web[1], service: "takoserver-compute-staging" }] },
    { ...attached, web: [attached.web[0]!, { ...attached.web[1], entrypoint: "another" }] },
    { ...attached, web: [...attached.web, attached.web[0]!] },
    { ...attached, owner: JSON.stringify([p]) },
  ]) expect(() => assertCustomerStagingImage(compute(digest), accountId, p, altered)).toThrow("customer_staging_");
});

test("code update requires an existing reviewed role and preserves every runtime setting", async () => {
  type Version = Parameters<typeof assertCustomerCodeOnlyVersion>[0];
  const version = (role: "authority" | "host"): Version => ({
    id: "11111111-2222-3333-4444-555555555555",
    message: "customer staging sha256:" + "a".repeat(64),
    script: { handlers: ["fetch"], named_handlers: role === "host"
      ? [{ name: "CustomerRunnerHostObject", handlers: ["class"] }] : [],
      last_deployed_from: "wrangler", etag: "old" },
    bindings: role === "host" ? [
      { name: "CUSTOMER_RUNNER_OWNER", type: "service", service: "takosumi-customer-authority-staging" },
      { name: "CUSTOMER_RUNNER_DO", type: "durable_object_namespace", namespace_id: "b".repeat(32) },
    ] : [{ name: "TAKOSUMI_CONTROL_DB", type: "d1", id: "33333333-2222-4444-9999-111111111111" }],
    runtime: role === "host" ? { migration_tag: "customer-host-v1", containers: [
      { images: { runner: "registry.cloudflare.com/" + accountId + "/runner@sha256:" + "8".repeat(64) } },
    ] } : { migration_tag: null, containers: [] },
  });
  for (const role of ["authority", "host"] as const) {
    const before = version(role);
    const after = structuredClone(before);
    after.id = "22222222-2222-3333-4444-555555555555";
    after.script.etag = "new";
    expect(() => assertCustomerCodeOnlyVersion(before, after, role)).not.toThrow();
    for (const changed of [
      { ...after, bindings: [...after.bindings, { name: "PUBLIC", type: "plain_text", text: "1" }] },
      { ...after, runtime: { ...after.runtime, migration_tag: "unexpected" } },
    ]) {
      expect(() => assertCustomerCodeOnlyVersion(before, changed, role)).toThrow("code_only_settings_changed");
    }
    if (role === "host") {
      expect(() => assertCustomerCodeOnlyVersion(before,
        { ...after, script: { ...after.script, named_handlers: [] } }, role)).toThrow("code_only_settings_changed");
      const changed = structuredClone(after);
      changed.runtime.containers[0]!.images.runner = "registry.cloudflare.com/" + accountId + "/other@sha256:" + "8".repeat(64);
      expect(() => assertCustomerCodeOnlyVersion(before, changed, role)).toThrow("code_only_settings_changed");
    }
  }
  for (const args of [
    ["code-plan", "--role", "production", "--pin", "/unread"],
    ["code-update", "--role", "host", "--pin", "/unread"],
    ["code-update", "--role", "host", "--pin", "/unread", "--predecessor", "bad", "--confirmation", "bad", "--reviewer", "operator:reviewer"],
  ]) await expect(runCustomerStaging(args)).rejects.toThrow("code_arguments");
});

test("personal opt-in derives only executor, profile and scope from the unchanged Workspace pin", async () => {
  const workspacePin = await profile();
  const pair = await customerStagingAccountPair(workspacePin, connection);
  expect(pair[0]).toBe(workspacePin);
  const { executorId: _executor, profileId: _profile, registrationScope: _scope, ...unchanged } = pair[1];
  const { executorId: _priorExecutor, profileId: _priorProfile, ...original } = workspacePin;
  expect(unchanged).toEqual(original);
  expect(pair[1]).toMatchObject({ executorId: "customer.cloudflare.account", registrationScope: "account" });
  expect(pair[1].profileId).not.toBe(workspacePin.profileId);
  expect(JSON.parse(customerStagingWorkers(pair, "33333333-2222-4444-9999-111111111111")
    .authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER)).toEqual([workspacePin, pair[1]]);
  await expect(customerStagingAccountPair(workspacePin, { ...connection, scope: "workspace" } as ProviderConnection))
    .rejects.toThrow("customer_staging_connection");
});

test("account scope selects oldest non-archived personal Workspace then requires active owner and v84", async () => {
  const workspacePin = await profile();
  const db = "33333333-2222-4444-9999-111111111111";
  const result = (oldest: { id: string; management_state: string } | undefined, member = true) =>
    (async (_path: string, request?: { sql: string; params: unknown[] }) => {
      expect(request?.params).toBeDefined();
      if (request!.sql.includes("order by created_at,id")) {
        expect(request!.sql).toContain("workspace_type='personal'");
        expect(request!.sql).toContain("archivedAt");
        expect(request!.sql).not.toContain("management_state='active'");
      } else {
        expect(request!.sql).toContain("role.value='owner'");
        expect(request!.sql).toContain("version=84");
        expect(request!.sql).toContain("k.space_id is null");
      }
      return [{ success: true, results: request!.sql.includes("order by created_at,id")
        ? (oldest ? [oldest] : []) : member ? [{ account_id: workspacePin.ownerAccountId }] : [] }];
    }) as Parameters<typeof verifiedAccountPair>[0];
  const pair = await verifiedAccountPair(result({ id: workspacePin.workspaceId, management_state: "active" }),
    db, workspacePin, connection);
  expect(pair[1].registrationScope).toBe("account");
  for (const row of [
    { id: "another", management_state: "active" },
    { id: workspacePin.workspaceId, management_state: "frozen" },
  ]) await expect(verifiedAccountPair(result(row), db, workspacePin, connection))
    .rejects.toThrow("customer_staging_account_workspace");
  await expect(verifiedAccountPair(result(undefined), db, workspacePin, connection))
    .rejects.toThrow("customer_staging_account_workspace");
  await expect(verifiedAccountPair(result({ id: workspacePin.workspaceId, management_state: "active" }, false),
    db, workspacePin, connection)).rejects.toThrow("customer_staging_account_membership");
});

test("authority accepts omitted named handlers and account update replaces only one pin", async () => {
  type Version = Parameters<typeof assertCustomerAccountVersion>[0];
  const workspacePin = await profile();
  const pair = await customerStagingAccountPair(workspacePin, connection);
  const legacy = JSON.stringify(workspacePin), account = JSON.stringify(pair);
  const before: Version = { id: "11111111-2222-3333-4444-555555555555",
    message: "customer staging sha256:" + "a".repeat(64),
    script: { handlers: ["fetch"], last_deployed_from: "wrangler" },
    runtime: { compatibility_date: "2026-12-25", containers: [] },
    bindings: [
      { name: "TAKOSUMI_CONTROL_DB", type: "d1", id: "33333333-2222-4444-9999-111111111111" },
      { name: "TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER", type: "plain_text", text: legacy },
    ] };
  const after = structuredClone(before);
  after.id = "22222222-2222-3333-4444-555555555555";
  after.bindings[1]!.text = account;
  expect(() => assertCustomerAccountVersion(before, after, legacy, account)).not.toThrow();
  after.script.named_handlers = [];
  expect(() => assertCustomerAccountVersion(before, after, legacy, account)).not.toThrow();
  expect(() => assertCustomerCodeOnlyVersion(after, after, "authority")).not.toThrow();
  expect(() => assertCustomerCodeOnlyVersion(before, after, "authority"))
    .toThrow("code_only_settings_changed");
  const extra = structuredClone(after);
  extra.bindings.push({ name: "UNREVIEWED", type: "plain_text", text: "1" });
  expect(() => assertCustomerAccountVersion(before, extra, legacy, account))
    .toThrow("account_settings_changed");
  for (const args of [
    ["account-plan", "--role", "host", "--pin", "/unread"],
    ["account-update", "--role", "authority", "--pin", "/unread"],
    ["account-update", "--role", "host", "--pin", "/unread", "--predecessor",
      before.id, "--confirmation", "sha256:" + "a".repeat(64), "--reviewer", "operator:reviewer"],
  ]) await expect(runCustomerStaging(args)).rejects.toThrow("account_arguments");
});

test("disconnect restores only unchanged staging settings with matching sealed artifacts", async () => {
  const pin = await profile();
  const entry = "sha256:" + "5".repeat(64), executor = "sha256:" + "6".repeat(64);
  const text = (name: string, value: string) => ({ name, type: "plain_text", text: value });
  const baseline = [
    text("TAKOSUMI_ENVIRONMENT", "staging"), text("TAKOSUMI_DEFAULT_RUNNER_PROFILE_ID", "opentofu-default"),
    text("TAKOSUMI_TAKOFORM_RUNNER_IMAGE", "ghcr.io/takos-inc/takosumi-runner@" + executor),
    { name: "TAKOSUMI_CONTROL_DB", type: "d1", id: "11111111-2222-3333-4444-555555555555" },
  ];
  const prior = { resources: { script_runtime: { migration_tag: "v9" }, bindings: [
    ...baseline, text("TAKOSUMI_ENABLED_RUNNER_PROFILES", "opentofu-default"),
  ] } };
  const attached = [
    ...baseline, text("TAKOSUMI_ENABLED_RUNNER_PROFILES", "opentofu-default," + pin.profileId),
    text("TAKOSUMI_CUSTOMER_RUNNERS", JSON.stringify([pin])),
    { name: "CUSTOMER_RUNNER_CLOUD_HOST", type: "service", service: "takosumi-customer-container-staging" },
  ];
  const pins = [text("TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST", entry), text("TAKOSUMI_RUNNER_ARTIFACT_DIGEST", entry),
    text("TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST", executor)];
  const scope = (bindings: unknown[]) => customerRestoreScope({
    annotations: { "workers/message": "takosumi-platform-staging-code " + entry },
    resources: { ...prior.resources, bindings },
  }, prior, accountId);
  expect(scope(attached).profileId).toBe(pin.profileId);
  expect(scope([...attached, ...pins]).profileId).toBe(pin.profileId);
  expect(() => scope([...attached, pins[1]])).toThrow("restore_artifacts");
  expect(() => scope([...attached, pins[0], pins[1], { ...pins[2], text: entry }])).toThrow("restore_artifacts");
  expect(() => scope([...attached, text("UNREVIEWED", "1")])).toThrow("restore_profiles");
  expect(() => scope(attached.map(item => item.name === "TAKOSUMI_DEFAULT_RUNNER_PROFILE_ID"
    ? text(item.name, pin.profileId) : item))).toThrow("restore_delta");
});
