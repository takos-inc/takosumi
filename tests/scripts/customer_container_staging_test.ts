import { expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { validateCloudflareContainerConnection } from "../../providers/cloudflare/container-launch.ts";
import { assertCustomerAccountVersion, assertCustomerCodeOnlyVersion, assertCustomerHostImageVersion, assertCustomerImagePair, assertCustomerStagingImage, customerStagingInventory, readCustomerUpdate, customerRestoreScope, customerStagingAccountPair, customerStagingPin, customerStagingWorkers, hasNoCustomerWorkerRoutes, runCustomerStaging, verifiedAccountPair } from "../../scripts/customer-container-staging.ts";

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

async function profile(imageDigest = "sha256:" + "8".repeat(64), source = connection) {
  const target = { connectionId: source.id, ownerAccountId: source.ownerAccountId,
    workspaceId: "ws_customer", imageDigest, executorId: "customer.cloudflare" };
  const revision = await stableJsonDigest(source);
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

type Snapshot = Parameters<typeof assertCustomerCodeOnlyVersion>[0];

async function rollout(currentConnection: ProviderConnection = connection) {
  const oldPin = await customerStagingPin(await profile(), accountId, connection);
  const newPin = await customerStagingPin(await profile("sha256:" + "a".repeat(64), currentConnection),
    accountId, currentConnection);
  const previous = await customerStagingAccountPair(oldPin, connection);
  const next = await customerStagingAccountPair(newPin, currentConnection);
  const oldRevision = await stableJsonDigest(connection);
  const db = "33333333-2222-4444-9999-111111111111";
  const old = customerStagingWorkers(previous, db);
  const target = customerStagingWorkers(next, db);
  const web = "takosumi-staging";
  const compute = "takoserver-compute-staging";
  const ns = "b".repeat(32);
  const binding = { type: "d1", name: "TAKOSUMI_CONTROL_DB", id: db, database_id: db };
  const plain = (name: string, text: string) => ({ name, text, type: "plain_text" });
  const asVars = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => plain(k, v));
  const version = (bindings: Record<string, unknown>[], containers: Record<string, unknown>[]): Snapshot => ({
    id: "33333333-1111-2222-8888-000000000000", bindings,
    message: "customer staging sha256:" + "0".repeat(64),
    script: { handlers: ["fetch"], named_handlers: containers.length
      ? [{ name: "CustomerRunnerHostObject", handlers: ["class"] }] : [], last_deployed_from: "wrangler" },
    runtime: { containers, migration_tag: "v1" },
  });
  const authorityVersion = (cfg: typeof old) =>
    version([binding, ...asVars(cfg.authority.vars)], []);
  const hostVersion = (cfg: typeof old) =>
    version([
      ...asVars(cfg.host.vars),
      { name: "CUSTOMER_RUNNER_OWNER", type: "service", service: old.authority.name, environment: "production" },
      { name: "CUSTOMER_RUNNER_DO", type: "durable_object_namespace", class_name: "CustomerRunnerHostObject", namespace_id: ns },
    ], [{ name: old.host.name, class_name: "CustomerRunnerHostObject",
      images: { runner: cfg.host.containers[0]!.images.runner.image } }]);
  const service = (name: string, service: string) => ({ type: "service", name, service, environment: "production" });
  const versions = new Map<string, Snapshot>([
    [web, version([binding, plain("TAKOSUMI_ENVIRONMENT", "staging"),
      plain("TAKOSUMI_CUSTOMER_RUNNERS", JSON.stringify(previous)),
      plain("TAKOSUMI_ENABLED_RUNNER_PROFILES", previous.map(item => item.profileId).join(",")),
      plain("TAKOSUMI_TAKOFORM_RUNNER_IMAGE", "ghcr.io/takos-inc/takosumi-runner@" + newPin.imageDigest),
      service("TAKOSUMI_EXECUTION_HOST", "takoserver-control-staging"),
      service("CUSTOMER_RUNNER_CLOUD_HOST", old.host.name)], [])],
    [compute, version([plain("COMPUTE_IMAGE_NAME", "runner"), plain("COMPUTE_IMAGE_DIGEST", newPin.imageDigest)],
      [{ images: { runner: target.host.containers[0]!.images.runner.image } }])],
    [old.authority.name, authorityVersion(old)], [old.host.name, hostVersion(old)],
  ]);
  let registration: Record<string, unknown> | undefined;
  const get = async (path: string, sql?: { sql: string; params: unknown[] }) => {
    if (path === "/d1/database/" + db + "/query" && sql) {
      const statement = sql.sql.toLowerCase().trimStart();
      expect(statement).toMatch(/^(select|with)\s/u);
      const answer = (results: unknown[]) => [{ success: true, results }];
      if (statement.startsWith("select k.connection_json"))
        return answer([{ owner_account_id: currentConnection.ownerAccountId,
          connection_json: JSON.stringify(currentConnection) }]);
      if (statement.startsWith("select id,management_state"))
        return answer([{ id: oldPin.workspaceId, management_state: "active" }]);
      if (statement.startsWith("select m.account_id")) return answer([{ account_id: oldPin.ownerAccountId }]);
      if (statement.includes("max(version)")) return answer([{ version: 84 }]);
      if (statement.includes("from customer_runner_registrations")) return answer(registration ? [registration] : []);
      return answer([]);
    }
    if (path === "/workers/scripts") return [...versions.keys()].map(id => ({ id, routes: null }));
    if (path.startsWith("/workers/domains?service=")) return [];
    if (path === "/containers/applications") return [{
      name: old.host.name, account_id: accountId, scheduling_policy: "durable_object", durable_objects: { namespace_id: ns },
    }];
    const parts = path.split("/");
    const live = versions.get(parts[3]!);
    if (live) {
      if (parts[4] === "subdomain") return { enabled: false, previews_enabled: false };
      if (parts[4] === "schedules") return { schedules: [] };
      if (parts[4] === "deployments") return { deployments: [{ versions: [{ version_id: live.id, percentage: 100 }] }] };
      if (parts[4] === "versions") return { id: live.id, annotations: { "workers/message": live.message },
        resources: { bindings: live.bindings, script: live.script, script_runtime: live.runtime } };
    }
    throw new Error("unexpected read");
  };
  return { previous, next, old, target, versions, hostVersion, authorityVersion, web, compute, get,
    register(status: "active" | "retired" = "active") {
      registration = { id: "registration", profile_id: oldPin.profileId,
        owner_account_id: oldPin.ownerAccountId, workspace_id: oldPin.workspaceId,
        connection_id: oldPin.connectionId, connection_revision: oldRevision,
        host_option_id: oldPin.profileId, executor_id: oldPin.executorId,
        image_digest: oldPin.imageDigest, scope_kind: "workspace", status };
    },
    alterRegistration(patch: Record<string, unknown>) {
      if (!registration) throw new Error("registration missing");
      registration = { ...registration, ...patch };
    },
    check: () => customerStagingInventory(get, accountId, { ...oldPin }, { nextPin: { ...newPin } }),
    inspect: (refresh: boolean) => customerStagingInventory(get, accountId, { ...oldPin }, refresh ? "code-only" : undefined),
  };
}

test("changed verified connection keeps the serving private code lane with an exact historical registration", async () => {
  const refreshed = { ...connection, updatedAt: "2026-12-29T00:00:00Z" };
  const r = await rollout(refreshed);
  await expect(r.inspect(true)).rejects.toThrow("customer_staging_historical_registration");
  await expect(r.check()).rejects.toThrow("customer_staging_historical_registration");
  r.register("retired");
  expect((await r.inspect(true)).current.authority).toBeTruthy();
  expect((await r.check()).rotation?.step).toBe("authority");
  r.alterRegistration({ connection_revision: await stableJsonDigest(refreshed) });
  await expect(r.inspect(true)).rejects.toThrow("customer_staging_historical_registration");
  r.register("retired");
  const web = r.versions.get(r.web)!;
  const profiles = web.bindings.find(item => item.name === "TAKOSUMI_CUSTOMER_RUNNERS")!;
  profiles.text = JSON.stringify(r.next);
  await expect(r.inspect(true)).rejects.toThrow("customer_staging_historical_serving");
  profiles.text = JSON.stringify(r.previous);
  expect((await r.inspect(true)).current.host).toBeTruthy();
});

test("refreshed connection image switch requires old retirement and keeps both new profiles distinct", async () => {
  const r = await rollout({ ...connection, updatedAt: "2026-12-29T00:00:00Z" });
  r.register();
  expect((await r.inspect(true)).current.host).toBeTruthy();
  await expect(r.check()).rejects.toThrow("customer_staging_image_old_registration");
  r.register("retired");
  expect(r.previous[0].profileId).not.toBe(r.next[0].profileId);
  expect(r.previous[1].profileId).not.toBe(r.next[1].profileId);
  expect((await r.check()).rotation?.step).toBe("authority");
  r.versions.set(r.old.authority.name, r.authorityVersion(r.target));
  expect((await r.check()).rotation?.step).toBe("host");
  r.versions.set(r.old.host.name, r.hostVersion(r.target));
  expect((await r.check()).rotation?.step).toBe("web");
});

test("rotation is one way: update the authority before host, then attach the new Web pins", async () => {
  const r = await rollout();
  expect((await r.inspect(true)).current.host).toBeTruthy();
  await expect(r.inspect(false)).rejects.toThrow("customer_staging_image");
  expect((await r.check()).rotation?.step).toBe("authority");
  r.versions.set(r.old.host.name, r.hostVersion(r.target));
  await expect(r.check()).rejects.toThrow("image_order");
  r.versions.set(r.old.host.name, r.hostVersion(r.old));
  r.versions.set(r.old.authority.name, r.authorityVersion(r.target));
  expect((await r.check()).rotation?.step).toBe("host");
  await expect(r.inspect(true)).rejects.toThrow();
  r.versions.set(r.old.host.name, r.hostVersion(r.target));
  expect((await r.check()).rotation?.step).toBe("web");
  r.register();
  await expect(r.check()).rejects.toThrow("customer_staging_image_");
});

test("readback pins the uploaded version and stops on a registration racing the cutoff", async () => {
  const r = await rollout();
  const before = await r.check();
  const changed = r.authorityVersion(r.target);
  changed.id = "33333333-eeee-2222-8888-000000000000";
  r.versions.set(r.old.authority.name, changed);
  const verify = (id: string) => readCustomerUpdate(r.get, accountId, { ...r.previous[0] },
    { nextPin: { ...r.next[0] } }, before, "authority", id, "sha256:" + "0".repeat(64));
  expect((await verify(changed.id)).id).toBe(changed.id);
  await expect(verify("33333333-ffff-2222-8888-000000000000")).rejects.toThrow("switched_reconcile");
  const host = r.versions.get(r.old.host.name);
  r.register();
  await expect(verify(changed.id)).rejects.toThrow("switched_reconcile");
  await expect(r.check()).rejects.toThrow("customer_staging_image_");
  expect(r.versions.get(r.old.host.name)).toBe(host);
});

test("a new runner cannot change owner, image source, old credentials or a Cloudflare namespace", async () => {
  const r = await rollout();
  const old = r.hostVersion(r.old), next = r.hostVersion(r.target);
  const change = { accountId, priorDigest: r.previous[0].imageDigest, nextDigest: r.next[0].imageDigest };
  assertCustomerHostImageVersion(old, next, change);
  for (const patch of [{ ownerAccountId: "other" }, { connectionId: "other" },
    { profileId: r.previous[0].profileId }, { executorId: "other" }])
    expect(() => assertCustomerImagePair(r.previous, [{ ...r.next[0], ...patch }, r.next[1]])).toThrow();
  for (const field of ["namespace_id", "class_name"]) {
    const modified = structuredClone(next);
    modified.bindings.find(b => b.name === "CUSTOMER_RUNNER_DO")![field] = "other";
    expect(() => assertCustomerHostImageVersion(old, modified, change)).toThrow();
  }
  const drift = structuredClone(next);
  drift.runtime.migration_tag = "v2";
  expect(() => assertCustomerHostImageVersion(old, drift, change)).toThrow();
  const web = r.versions.get(r.web)!;
  web.bindings.find(b => b.name === "TAKOSUMI_TAKOFORM_RUNNER_IMAGE")!.text =
    "ghcr.io/takos-inc/takosumi-runner@" + r.previous[0].imageDigest;
  await expect(r.check()).rejects.toThrow("image_source");
  for (const action of ["image-plan", "image-update"]) {
    await expect(runCustomerStaging([action, "--role", "host", "--pin", "/old"])).rejects.toThrow("image_arguments");
    await expect(runCustomerStaging([action, "--role", "host", "--pin", "/old", "--next-pin", "/old"]))
      .rejects.toThrow("image_arguments");
  }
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
