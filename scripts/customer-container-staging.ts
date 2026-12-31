import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProviderConnection } from "takosumi-contract";
import { stableJsonDigest, stableStringify } from "../core/shared/runtime/digest.ts";
import { parseEnabledRunnerProfileIds } from "../core/domains/deploy-control/runner_profiles.ts";
import { validateCloudflarePrivateContainerHostConnection } from "../providers/cloudflare/container-launch.ts";
import type { CustomerCloudflareRunnerEnvPin } from "../worker/src/customer_runner_env.ts";
import { assertCustomerImageQuiescence } from "./customer-image-quiescence.ts";

const root = resolve(import.meta.dir, "..");
const platform = "takosumi-staging";
const compute = "takoserver-compute-staging";
const authority = "takosumi-customer-authority-staging";
const host = "takosumi-customer-container-staging";
const className = "CustomerRunnerHostObject";
const mode = "private-container-host-v1";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const image = /^sha256:[a-f0-9]{64}$/u;
const sha = (bytes: string | Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("customer_staging_" + code);
}
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  check(typeof value === "object" && value !== null && !Array.isArray(value), "read_shape");
  return value as Row;
}
function rows(value: unknown): Row[] {
  check(Array.isArray(value), "read_list");
  return value.map(row);
}
function one(list: Row[], key: string, value: unknown): Row {
  const found = list.filter(v => v[key] === value);
  check(found.length === 1, "identity");
  return found[0]!;
}

async function customerStagingPinAtRevision(value: unknown, accountId: string,
  connection: ProviderConnection, revision: string) {
  const pin = row(value);
  const { connectionId, workspaceId, ownerAccountId, imageDigest, executorId } = pin;
  const target = { connectionId, workspaceId, ownerAccountId, imageDigest, executorId };
  check(Object.values(target).every(v => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/u.test(v)) &&
    executorId === "customer.cloudflare" && typeof imageDigest === "string" && image.test(imageDigest) &&
    /^[a-f0-9]{32}$/u.test(accountId) && connection.ownerAccountId === ownerAccountId &&
    connection.id === connectionId && validateCloudflarePrivateContainerHostConnection(connection, accountId).ok &&
    ((connection.scope === "personal" && connection.workspaceId === undefined) ||
      (connection.scope === "workspace" && connection.workspaceId === workspaceId)), "connection");
  check(image.test(revision), "revision");
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7);
  check(isDeepStrictEqual(pin, { kind: "cloudflare", launchAuthority: mode, profileId, ...target,
    accountId, imageName: "runner", instance: "standard-1", serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST",
    label: "Cloudflare Containers" }), "pin");
  return value as CustomerCloudflareRunnerEnvPin;
}

export async function customerStagingPin(value: unknown, accountId: string, connection: ProviderConnection) {
  return customerStagingPinAtRevision(value, accountId, connection, await stableJsonDigest(connection));
}

async function accountPairAtRevision(workspacePin: CustomerCloudflareRunnerEnvPin, revision: string): Promise<
  readonly [CustomerCloudflareRunnerEnvPin, CustomerCloudflareRunnerEnvPin]> {
  const target = { connectionId: workspacePin.connectionId, workspaceId: workspacePin.workspaceId,
    ownerAccountId: workspacePin.ownerAccountId, imageDigest: workspacePin.imageDigest,
    executorId: "customer.cloudflare.account" };
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7);
  return [workspacePin, { ...workspacePin, executorId: target.executorId, profileId,
    registrationScope: "account" }];
}

/** Keep the existing Workspace pin byte-for-byte; the account option differs
 * only by executor/profile identity and its explicit registration scope. */
export async function customerStagingAccountPair(workspacePin: CustomerCloudflareRunnerEnvPin,
  connection: ProviderConnection): Promise<readonly [CustomerCloudflareRunnerEnvPin, CustomerCloudflareRunnerEnvPin]> {
  await customerStagingPin(workspacePin, workspacePin.accountId, connection);
  return accountPairAtRevision(workspacePin, await stableJsonDigest(connection));
}

export function customerStagingWorkers(pin: CustomerCloudflareRunnerEnvPin | readonly [
  CustomerCloudflareRunnerEnvPin, CustomerCloudflareRunnerEnvPin], databaseId: string) {
  const workspacePin = Array.isArray(pin) ? pin[0]! : pin as CustomerCloudflareRunnerEnvPin;
  check(uuid.test(databaseId) && workspacePin.launchAuthority === mode && image.test(workspacePin.imageDigest) &&
    /^[0-9a-f]{32}$/u.test(workspacePin.accountId), "scope");
  const mirror = "registry.cloudflare.com/" + workspacePin.accountId + "/takoserver-staging-runner@" + workspacePin.imageDigest;
  const base = {
    main: "index.mjs", compatibility_date: "2026-12-25",
    compatibility_flags: ["nodejs_compat", "enable_request_signal"], workers_dev: false, preview_urls: false,
  };
  return {
    authority: { ...base, name: authority,
      d1_databases: [{ binding: "TAKOSUMI_CONTROL_DB", database_id: databaseId }],
      vars: { TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER: JSON.stringify(pin) } },
    host: { ...base, name: host,
      services: [{ binding: "CUSTOMER_RUNNER_OWNER", service: authority }],
      durable_objects: { bindings: [{ name: "CUSTOMER_RUNNER_DO", class_name: className }] },
      exports: { [className]: { type: "durable-object", storage: "sqlite" } },
      containers: [{ name: host, class_name: className, scheduling_policy: "durable_object",
        images: { runner: { image: mirror } } }],
      vars: { CUSTOMER_RUNNER_LAUNCH_AUTHORITY: mode, CUSTOMER_RUNNER_ACCOUNT_ID: workspacePin.accountId,
        CUSTOMER_RUNNER_IMAGE_NAME: workspacePin.imageName, CUSTOMER_RUNNER_IMAGE_DIGEST: workspacePin.imageDigest,
        CUSTOMER_RUNNER_INSTANCE: workspacePin.instance, CUSTOMER_RUNNER_ENABLE_INTERNET: "true" } },
  };
}

async function bundle(role: "authority" | "host") {
  const file = role === "authority" ? "customer-runner-authority-entry.ts" : "customer-runner-entry.ts";
  const result = await Bun.build({ entrypoints: [join(root, "deploy/cloudflare", file)],
    target: "browser", minify: true, external: ["cloudflare:workers", "node:*"], throw: false });
  check(result.success && result.outputs.length === 1, "bundle");
  return new Uint8Array(await result.outputs[0]!.arrayBuffer());
}

function reader(accountId: string, token: string) {
  return async (path: string, sql?: { sql: string; params: unknown[] }, absent = false) => {
    const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + accountId + path, {
      method: sql ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      ...(sql ? { body: JSON.stringify(sql) } : {}),
    });
    const body = row(await response.json());
    if (absent) {
      check(!sql && response.status === 404 && body.success === false &&
        rows(body.errors).length === 1 && rows(body.errors)[0]?.code === 10007, "already_exists_or_unknown");
      return;
    }
    check(response.ok, "provider_" + response.status);
    check(body.success === true, "provider");
    if (body.result_info && Array.isArray(body.result)) {
      const info = row(body.result_info);
      check(!info.cursor && !info.cursors && Number(info.total_pages ?? 1) <= 1 &&
        Number(info.total_count ?? body.result.length) === body.result.length, "incomplete_inventory");
    }
    return body.result;
  };
}
type Read = ReturnType<typeof reader>;
async function active(get: Read, name: string) {
  const prefix = "/workers/scripts/" + name;
  const latest = rows(row(await get(prefix + "/deployments")).deployments)[0];
  const versions = rows(latest?.versions);
  const id = versions[0]?.version_id;
  check(versions.length === 1 && versions[0]?.percentage === 100 && typeof id === "string" && uuid.test(id), "sole_serving");
  return versionAt(get, name, id);
}
async function versionAt(get: Read, name: string, id: string) {
  const prefix = "/workers/scripts/" + name;
  const version = row(await get(prefix + "/versions/" + id));
  check(version.id === id, "version");
  const resources = row(version.resources);
  return { id, bindings: rows(resources.bindings), runtime: row(resources.script_runtime),
    script: row(resources.script),
    message: row(version.annotations)["workers/message"] };
}
type Active = Awaited<ReturnType<typeof active>>;
type PrivateRole = "authority" | "host";

function assertCustomerRoleRuntime(before: Active, after: Active, role: PrivateRole): void {
  const named = role === "host"
    ? [{ name: className, handlers: ["class"] }]
    : [];
  const priorNamed = role === "authority" && before.script.named_handlers === undefined
    ? [] : before.script.named_handlers;
  const nextNamed = role === "authority" && after.script.named_handlers === undefined
    ? [] : after.script.named_handlers;
  check(isDeepStrictEqual(before.script.handlers, ["fetch"]) &&
    isDeepStrictEqual(priorNamed, named) &&
    isDeepStrictEqual(after.script.handlers, before.script.handlers) &&
    isDeepStrictEqual(nextNamed, named) &&
    before.script.last_deployed_from === "wrangler" &&
    after.script.last_deployed_from === before.script.last_deployed_from &&
    isDeepStrictEqual(after.runtime, before.runtime), "code_only_settings_changed");
}

/** A code refresh may change the script etag, but not its authority or runtime. */
export function assertCustomerCodeOnlyVersion(before: Active, after: Active, role: PrivateRole): void {
  assertCustomerRoleRuntime(before, after, role);
  check(isDeepStrictEqual(after.bindings, before.bindings), "code_only_settings_changed");
}

/** Account opt-in changes exactly one authority plain-text pin, retaining the
 * original Workspace pin and all other runtime bindings verbatim. */
export function assertCustomerAccountVersion(before: Active, after: Active,
  legacy: string, pair: string): void {
  assertCustomerRoleRuntime(before, after, "authority");
  const expected = before.bindings.map(binding => binding.name ===
    "TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER" ?
    { name: binding.name, type: "plain_text", text: pair } : binding);
  check(before.bindings.length === 2 &&
    isDeepStrictEqual(one(before.bindings, "name", "TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER"),
      { name: "TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER", type: "plain_text", text: legacy }) &&
    isDeepStrictEqual(after.bindings, expected), "account_settings_changed");
}

function reviewedPrivateBundle(live: Active): string {
  check(typeof live.message === "string" &&
    /^customer staging sha256:[a-f0-9]{64}$/u.test(live.message), "prior_bundle_unreviewed");
  return live.message;
}

/** Workers with no routes are reported as either explicit null or an empty
 * array. Missing inventory and every other response remain unproven. */
export function hasNoCustomerWorkerRoutes(script: Row): boolean {
  return script.routes === null || (Array.isArray(script.routes) && script.routes.length === 0);
}

async function verifyPrivate(get: Read, scripts: Row[], name: string, live: Active, expected: Record<string, string>) {
  const prefix = "/workers/scripts/" + name;
  const [subdomain, domains, schedules] = await Promise.all([
    get(prefix + "/subdomain"), get("/workers/domains?service=" + name + "&environment=production"),
    get(prefix + "/schedules"),
  ]);
  check(row(subdomain).enabled === false && row(subdomain).previews_enabled === false &&
    rows(domains).length === 0 && rows(row(schedules).schedules).length === 0 &&
    hasNoCustomerWorkerRoutes(one(scripts, "id", name)), "public_route");
  for (const [key, text] of Object.entries(expected)) {
    const item = one(live.bindings, "name", key);
    check(item.type === "plain_text" && item.text === text, "pin_mismatch");
  }
}
function currentImage(live: Pick<Active, "runtime">, expected: string) {
  const maps = rows(live.runtime.containers);
  check(maps.length === 1 && isDeepStrictEqual(row(maps[0]?.images), { runner: expected }), "image");
}

// On first enrollment the verified Compute deployment supplies the image.
// A code-only refresh of an attached pair must preserve the image already
// bound by Web, the private authority and the private host. A newer Compute
// deployment is independent, but still has to match its own staging pin.
export function assertCustomerStagingImage(
  running: Pick<Active, "bindings" | "runtime">,
  accountId: string,
  pin: CustomerCloudflareRunnerEnvPin,
  attached?: { web: Row[]; owner: string },
) {
  const name = one(running.bindings, "name", "COMPUTE_IMAGE_NAME");
  const digest = one(running.bindings, "name", "COMPUTE_IMAGE_DIGEST");
  check(pin.accountId === accountId && /^[a-f0-9]{32}$/u.test(accountId) &&
    name.type === "plain_text" && name.text === "runner" && digest.type === "plain_text" &&
    typeof digest.text === "string" && image.test(digest.text), "compute_pin");
  currentImage(running, "registry.cloudflare.com/" + accountId + "/takoserver-staging-runner@" + digest.text);
  if (digest.text === pin.imageDigest) return;
  check(attached, "image");
  const binding = one(attached.web, "name", "CUSTOMER_RUNNER_CLOUD_HOST");
  const profiles = one(attached.web, "name", "TAKOSUMI_CUSTOMER_RUNNERS");
  const expected = attached.owner.startsWith("[") ? attached.owner : "[" + attached.owner + "]";
  check(binding.type === "service" && binding.service === host && binding.environment === "production" &&
    !binding.entrypoint && profiles.type === "plain_text" && profiles.text === expected &&
    isDeepStrictEqual(rows(JSON.parse(expected))[0], pin), "attached_image");
}

// Use only the identity already verified by the staging control plane.
// The CLI never receives the user's token or creates a registration.
async function verifiedPin(get: Read, accountId: string, profile: Row, db: string,
  allowHistorical = false) {
  const sql = `select k.connection_json,k.owner_account_id from connections k
    join workspaces w on w.id=?1 and w.management_state='active'
    join workspace_members m on m.workspace_id=w.id and m.account_id=k.owner_account_id and m.status='active'
    where k.id=?2 and k.owner_account_id=?3 and k.status='verified'
    and (k.space_id is null or k.space_id=w.id) and json_extract(w.record_json,'$.archivedAt') is null
    and exists (select 1 from json_each(m.record_json,'$.roles') role where role.value in ('owner','admin','member'))
    and exists (select 1 from schema_migrations where version=83)`;
  const result = rows(await get("/d1/database/" + db + "/query", {
    sql, params: [profile.workspaceId, profile.connectionId, profile.ownerAccountId],
  }));
  check(result.length === 1 && result[0]?.success === true, "ledger");
  const records = rows(result[0].results);
  check(records.length === 1 && typeof records[0]?.connection_json === "string", "membership");
  const connection = { ...row(JSON.parse(records[0].connection_json)), ownerAccountId: records[0].owner_account_id };
  const current = connection as ProviderConnection;
  try {
    return { pin: await customerStagingPin(profile, accountId, current), connection: current,
      priorRevision: undefined as string | undefined };
  } catch (error) {
    if (!allowHistorical || !(error instanceof Error) || error.message !== "customer_staging_pin") throw error;
  }
  // A changed credential record cannot rewrite a serving profile's past identity.
  // Require an exact saved registration revision; neither a guessed digest nor
  // a new enrollment is authority for the old pin.
  const historical = rows(await get("/d1/database/" + db + "/query", {
    sql: `select id,profile_id,owner_account_id,workspace_id,connection_id,
      connection_revision,host_option_id,executor_id,image_digest,scope_kind,status
      from customer_runner_registrations where profile_id=?`, params: [profile.profileId],
  }));
  check(historical.length === 1 && historical[0]?.success === true, "historical_read");
  const registrations = rows(historical[0].results);
  const revision = registrations[0]?.connection_revision;
  check(registrations.length > 0 && typeof revision === "string" && image.test(revision) &&
    revision !== await stableJsonDigest(current) && registrations.every(registration =>
      typeof registration.id === "string" && registration.id.length > 0 &&
      registration.profile_id === profile.profileId &&
      registration.owner_account_id === profile.ownerAccountId &&
      registration.workspace_id === profile.workspaceId &&
      registration.connection_id === profile.connectionId &&
      registration.connection_revision === revision &&
      registration.host_option_id === profile.profileId &&
      registration.executor_id === profile.executorId &&
      registration.image_digest === profile.imageDigest &&
      registration.scope_kind === "workspace" &&
      (registration.status === "active" || registration.status === "retired")), "historical_registration");
  return { pin: await customerStagingPinAtRevision(profile, accountId, current, revision),
    connection: current, priorRevision: revision };
}

export async function verifiedAccountPair(get: Read, db: string, workspacePin: CustomerCloudflareRunnerEnvPin,
  connection: ProviderConnection, priorRevision?: string) {
  if (priorRevision) await customerStagingPinAtRevision(workspacePin, workspacePin.accountId, connection, priorRevision);
  check(connection.scope === "personal" && connection.workspaceId === undefined, "account_connection");
  const oldest = rows(await get("/d1/database/" + db + "/query", {
    sql: `select id,management_state from workspaces where owner_user_id=?1
      and workspace_type='personal' and json_extract(record_json,'$.archivedAt') is null
      order by created_at,id limit 1`, params: [workspacePin.ownerAccountId],
  }));
  check(oldest.length === 1 && oldest[0]?.success === true, "account_workspace_read");
  const workspaces = rows(oldest[0].results);
  // Do not skip a suspended older personal Workspace to adopt a later one.
  check(workspaces.length === 1 && workspaces[0]?.id === workspacePin.workspaceId &&
    workspaces[0]?.management_state === "active", "account_workspace");
  const current = rows(await get("/d1/database/" + db + "/query", {
    sql: `select m.account_id from workspace_members m join connections k
      on k.id=?1 and k.owner_account_id=?2 and k.status='verified' and k.space_id is null
      where m.workspace_id=?3 and m.account_id=?2 and m.status='active'
      and exists (select 1 from json_each(m.record_json,'$.roles') role where role.value='owner')
      and exists (select 1 from schema_migrations where version=84)`,
    params: [workspacePin.connectionId, workspacePin.ownerAccountId, workspacePin.workspaceId],
  }));
  check(current.length === 1 && current[0]?.success === true &&
    rows(current[0].results).length === 1, "account_membership");
  return priorRevision ? accountPairAtRevision(workspacePin, priorRevision)
    : customerStagingAccountPair(workspacePin, connection);
}

type CustomerPair = Awaited<ReturnType<typeof verifiedAccountPair>>;
type StagingImageChange = { nextPin: Row };

/** Both sets refer to the same personal connection and Workspace. The old
 * revision may be historical. A new image cannot add a scope, move an owner,
 * carry a profile forward or opt in a customer. */
export function assertCustomerImagePair(prior: CustomerPair, next: CustomerPair) {
  const identities = [...prior, ...next].map(p => p.profileId);
  check(prior.length === 2 && next.length === 2 && new Set(identities).size === 4 &&
    prior[0].imageDigest !== next[0].imageDigest &&
    prior[1].imageDigest === prior[0].imageDigest && next[1].imageDigest === next[0].imageDigest &&
    prior[0].executorId === "customer.cloudflare" && prior[1].executorId === "customer.cloudflare.account" &&
    prior[0].registrationScope === undefined && prior[1].registrationScope === "account" &&
    prior.every((old, i) => isDeepStrictEqual(next[i], {
      ...old, profileId: next[i]!.profileId, imageDigest: next[0].imageDigest,
    })), "image_pair");
}

type HostImageChange = { accountId: string; priorDigest: string; nextDigest: string };

/** A new image can change exactly two places on this private Worker.
 * In particular the DO namespace, service and runtime settings stay put. */
export function assertCustomerHostImageVersion(before: Active, after: Active, change: HostImageChange) {
  const { accountId, priorDigest, nextDigest } = change;
  check(/^[a-f0-9]{32}$/u.test(accountId) && image.test(priorDigest) && image.test(nextDigest) &&
    priorDigest !== nextDigest, "host_image");
  const ref = "registry.cloudflare.com/" + accountId + "/takoserver-staging-runner@";
  const expected = structuredClone(before);
  const prior = one(expected.bindings, "name", "CUSTOMER_RUNNER_IMAGE_DIGEST");
  const tenant = one(expected.bindings, "name", "CUSTOMER_RUNNER_ACCOUNT_ID");
  check(prior.type === "plain_text" && prior.text === priorDigest &&
    tenant.type === "plain_text" && tenant.text === accountId &&
    isDeepStrictEqual(expected.runtime.containers, [{ class_name: className, name: host,
      images: { runner: ref + priorDigest } }]), "host_image");
  prior.text = nextDigest;
  expected.runtime.containers = [{ class_name: className, name: host, images: { runner: ref + nextDigest } }];
  assertCustomerCodeOnlyVersion(expected, after, "host");
}

async function rotationFor(get: Read, db: string, pin: CustomerCloudflareRunnerEnvPin,
  connection: ProviderConnection, rawNext: Row, web: Active, running: Active, priorRevision?: string) {
  const next = await customerStagingPin(rawNext, pin.accountId, connection);
  const priorPair = await verifiedAccountPair(get, db, pin, connection, priorRevision);
  const nextPair = await customerStagingAccountPair(next, connection);
  assertCustomerImagePair(priorPair, nextPair);
  // Require the same standard artifact in the serving Web release and the
  // account-local Compute mirror. A tag or an arbitrary image is insufficient.
  const standard = one(web.bindings, "name", "TAKOSUMI_TAKOFORM_RUNNER_IMAGE");
  check(standard.type === "plain_text" && standard.text ===
    "ghcr.io/takos-inc/takosumi-runner@" + next.imageDigest, "image_source");
  assertCustomerStagingImage(running, pin.accountId, next);
  assertCustomerStagingImage(running, pin.accountId, pin,
    { web: web.bindings, owner: JSON.stringify(priorPair) });
  return { priorPair, nextPair, previous: customerStagingWorkers(priorPair, db),
    target: customerStagingWorkers(nextPair, db) };
}

export async function customerStagingInventory(
  get: Read, accountId: string, rawPin: Row, operation?: "code-only" | StagingImageChange,
) {
  const [web, runningCompute, scripts, applications] = await Promise.all([
    active(get, platform), active(get, compute), get("/workers/scripts").then(rows),
    get("/containers/applications").then(rows),
  ]);
  check(scripts.some(item => item.id === platform) && scripts.some(item => item.id === compute) &&
    one(web.bindings, "name", "TAKOSUMI_ENVIRONMENT").text === "staging" &&
    one(web.bindings, "name", "TAKOSUMI_EXECUTION_HOST").service === "takoserver-control-staging", "platform");
  const binding = one(web.bindings, "name", "TAKOSUMI_CONTROL_DB");
  const db = binding.id;
  check(binding.type === "d1" && typeof db === "string" && uuid.test(db) && binding.database_id === db, "database");
  const { pin, connection, priorRevision } = await verifiedPin(get, accountId, rawPin, db,
    operation === "code-only" || typeof operation === "object");
  if (priorRevision) {
    const priorPair = await verifiedAccountPair(get, db, pin, connection, priorRevision);
    const attached = one(web.bindings, "name", "TAKOSUMI_CUSTOMER_RUNNERS");
    const service = one(web.bindings, "name", "CUSTOMER_RUNNER_CLOUD_HOST");
    const enabled = one(web.bindings, "name", "TAKOSUMI_ENABLED_RUNNER_PROFILES");
    check(attached.type === "plain_text" && attached.text === JSON.stringify(priorPair) &&
      service.type === "service" && service.service === host && service.environment === "production" &&
      !service.entrypoint && enabled.type === "plain_text" && typeof enabled.text === "string" &&
      priorPair.every(item => parseEnabledRunnerProfileIds(enabled.text as string)
        .filter(id => id === item.profileId).length === 1), "historical_serving");
  }
  const rotation = typeof operation === "object"
    ? await rotationFor(get, db, pin, connection, operation.nextPin, web, runningCompute, priorRevision)
    : undefined;
  let config = rotation?.previous ?? customerStagingWorkers(pin, db);
  const current = { authority: "", host: "" };
  if (scripts.some(item => item.id === authority)) {
    const version = await active(get, authority);
    const ownerPin = one(version.bindings, "name", "TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER");
    if (ownerPin.text !== config.authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER) {
      config = rotation ? { ...config, authority: rotation.target.authority }
        : customerStagingWorkers(await verifiedAccountPair(get, db, pin, connection, priorRevision), db);
    }
    await verifyPrivate(get, scripts, authority, version, config.authority.vars);
    const attached = one(version.bindings, "name", "TAKOSUMI_CONTROL_DB");
    check(version.bindings.length === 2 && attached.type === "d1" &&
      attached.id === db && attached.database_id === db, "owner_database");
    current.authority = version.id;
  }
  if (scripts.some(item => item.id === host)) {
    const version = await active(get, host);
    if (rotation && one(version.bindings, "name", "CUSTOMER_RUNNER_IMAGE_DIGEST").text ===
      rotation.nextPair[0].imageDigest) {
      check(config.authority === rotation.target.authority, "image_order");
      config = rotation.target;
    }
    await verifyPrivate(get, scripts, host, version, config.host.vars);
    const owner = one(version.bindings, "name", "CUSTOMER_RUNNER_OWNER");
    const storage = one(version.bindings, "name", "CUSTOMER_RUNNER_DO");
    check(current.authority && version.bindings.length === 8 && owner.service === authority &&
      owner.type === "service" && owner.environment === "production" && !owner.entrypoint &&
      storage.type === "durable_object_namespace" && storage.class_name === className &&
      typeof storage.namespace_id === "string" && /^[a-f0-9]{32}$/u.test(storage.namespace_id), "host_bindings");
    currentImage(version, config.host.containers[0]!.images.runner.image);
    const app = one(applications, "name", host);
    check(app.account_id === accountId && app.scheduling_policy === "durable_object" &&
      row(app.durable_objects).namespace_id === storage.namespace_id, "application");
    current.host = version.id;
  } else {
    check(!applications.some(item => item.name === host), "orphan_application");
  }
  if (rotation) {
    check(current.authority && current.host, "image_requires_existing_pair");
    await assertCustomerImageQuiescence(get, db, rotation.priorPair, rotation.nextPair, priorRevision);
    const step = config.authority !== rotation.target.authority ? "authority"
      : config.host !== rotation.target.host ? "host" : "web";
    return { config, current, platformVersion: web.id, computeVersion: runningCompute.id,
      rotation: { target: rotation.target, step } };
  }
  assertCustomerStagingImage(runningCompute, accountId, pin,
    operation === "code-only" && current.host && current.authority
      ? { web: web.bindings, owner: config.authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER }
      : undefined);
  return { config, current, platformVersion: web.id, computeVersion: runningCompute.id };
}

const inventory = customerStagingInventory;

function committedSource(): string {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 30_000 });
    check(result.status === 0, "git");
    return result.stdout.trim();
  };
  const commit = git("rev-parse", "HEAD");
  check(/^[a-f0-9]{40}$/u.test(commit) && !git("status", "--porcelain"), "uncommitted_source");
  return commit;
}

async function upload(config: { name: string }, bytes: Uint8Array, id: string, token: string,
  create?: () => Promise<void>, code?: { get: Read; role: PrivateRole; prior: Active;
    account?: { legacy: string; pair: string }; hostImage?: HostImageChange }) {
  const wrangler = process.env.TAKOSUMI_CONTAINER_WRANGLER;
  const tmp = process.env.TMPDIR;
  check(wrangler && isAbsolute(wrangler) && tmp && isAbsolute(tmp) &&
    !realpathSync(tmp).startsWith(root + sep), "operator_paths");
  const dir = mkdtempSync(join(tmp, "customer-container-"));
  try {
    const run = (...args: string[]) => spawnSync(wrangler, args, {
      cwd: dir, encoding: "utf8", timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
      env: { HOME: process.env.HOME, TMPDIR: dir, PATH: process.env.PATH, CI: "true", NO_COLOR: "1",
        WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false", CLOUDFLARE_ACCOUNT_ID: id,
        CLOUDFLARE_API_TOKEN: token },
    });
    check(run("--version").stdout?.trim() === "4.177.0", "wrangler_version");
    writeFileSync(join(dir, "index.mjs"), bytes, { flag: "wx", mode: 0o600 });
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config), { flag: "wx", mode: 0o600 });
    const args = ["deploy", "--no-bundle", "--config", "wrangler.json", "--strict",
      "--message", "customer staging " + sha(bytes)];
    const dry = run(...args, "--dry-run", "--outdir", "bundle");
    check(dry.status === 0, "invalid_" + (config.name === host ? "host" : "authority") + "_bundle");
    const codeArgs = ["versions", "upload", "index.mjs", "--no-bundle", "--config", "wrangler.json",
      "--strict", "--message", "customer staging " + sha(bytes)];
    if (code) {
      const codeDry = run(...codeArgs, "--dry-run", "--outdir", "bundle-version");
      check(codeDry.status === 0, "invalid_code_bundle");
    }
    if (!create) return;
    await create();
    if (!code) {
      const result = run(...args);
      check(result.status === 0, "upload_unknown_inspect_before_retry");
      return;
    }
    // Upload an immutable non-serving Version first. A code candidate with a
    // changed binding, Container, namespace, handler, or migration is never
    // activated. Recheck the serving predecessor before the explicit cutover.
    const tag = "customer-code-" + randomBytes(16).toString("hex");
    const uploaded = run(...codeArgs, "--tag", tag);
    check(uploaded.status === 0, "code_upload_unknown_inspect_before_retry");
    const matches = [...`${uploaded.stdout}\n${uploaded.stderr}`.matchAll(
      /(?:^|\n)Worker Version ID:\s*([a-f0-9-]{36})(?:\r?$)/gmu)];
    const candidateId = matches[0]?.[1];
    check(matches.length === 1 && candidateId && uuid.test(candidateId), "code_candidate_unknown");
    const candidate = await versionAt(code.get, config.name, candidateId);
    check(candidate.message === "customer staging " + sha(bytes), "code_candidate_identity");
    if (code.account) assertCustomerAccountVersion(code.prior, candidate, code.account.legacy, code.account.pair);
    else if (code.hostImage) assertCustomerHostImageVersion(code.prior, candidate, code.hostImage);
    else assertCustomerCodeOnlyVersion(code.prior, candidate, code.role);
    await create();
    const activated = run("versions", "deploy", candidateId + "@100%", "--config", "wrangler.json",
      "--message", "customer staging " + sha(bytes), "--yes");
    check(activated.status === 0, "code_activation_unknown_inspect_before_retry");
    return candidateId;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runCustomerStaging(args: string[]) {
  if (args[0] === "code-plan" || args[0] === "code-update" ||
    args[0] === "image-plan" || args[0] === "image-update") {
    return runCustomerStagingCode(args);
  }
  if (args[0] === "account-plan" || args[0] === "account-update") {
    return runCustomerStagingAccount(args);
  }
  const [action, pinArg, file, digestArg, confirmation, reviewerArg, reviewer] = args;
  const plan = action === "plan";
  check((plan && args.length === 3 || (action === "authority" || action === "host") && args.length === 7 &&
    digestArg === "--confirmation" && image.test(confirmation ?? "") && reviewerArg === "--reviewer" &&
    /^operator:[a-zA-Z0-9._@-]{3,128}$/u.test(reviewer ?? "")) &&
    pinArg === "--pin" && file && isAbsolute(file), "arguments");
  try {
    const stat = lstatSync(file);
    check(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
      stat.size < 16384 && !realpathSync(file).startsWith(root + sep), "operator_pin");
    const pin = row(JSON.parse(readFileSync(file, "utf8")));
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    check(account && /^[0-9a-f]{32}$/u.test(account) && account === pin.accountId &&
      token && /^[!-~]{1,4096}$/u.test(token), "credentials");
    const get = reader(account, token);
    const commit = plan ? undefined : committedSource();
    const [ownerBytes, hostBytes, before] = await Promise.all([
      bundle("authority"), bundle("host"), inventory(get, account, pin),
    ]);
    const source = { authority: sha(ownerBytes), host: sha(hostBytes) };
    for (const role of ["authority", "host"] as const) {
      if (!before.current[role]) continue;
      const version = await active(get, before.config[role].name);
      check(version.id === before.current[role] && version.message === "customer staging " + source[role],
        "prior_bundle_mismatch");
    }
    const digest = sha(stableStringify({ source, before }));
    const next = !before.current.authority ? "authority" : !before.current.host ? "host" : "ready";
    if (plan) {
      await upload(before.config.authority, ownerBytes, account, token);
      await upload(before.config.host, hostBytes, account, token);
      return console.log(JSON.stringify({ next, source, confirmation: digest, ...before.current }));
    }
    check(next === action && digest === confirmation, "changed");
    const bytes = action === "host" ? hostBytes : ownerBytes;
    const config = before.config[action];
    // Serialize this operator's first provisioning, and check the exact Worker
    // again immediately before Wrangler. A list omission is not absence.
    const lockRoot = join(homedir(), ".local", "state", "takos");
    mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
    const lock = join(lockRoot, "customer-container-staging.lock");
    mkdirSync(lock, { mode: 0o700 });
    try {
      await upload(config, bytes, account, token, async () => {
        check(committedSource() === commit && isDeepStrictEqual(await inventory(get, account, pin), before), "drift");
        await get("/workers/scripts/" + config.name + "/deployments", undefined, true);
      });
      const after = await inventory(get, account, pin);
      const other = action === "host" ? "authority" : "host";
      check(after.current[action] && after.current[other] === before.current[other] &&
        before.platformVersion === after.platformVersion && before.computeVersion === after.computeVersion &&
        isDeepStrictEqual(before.config, after.config), "incomplete");
      const version = await active(get, after.config[action].name);
      check(version.id === after.current[action] && version.message === "customer staging " + sha(bytes), "upload_identity");
      console.log(JSON.stringify({ stage: action, version: version.id, status: "private-ready", reviewer, commit, confirmation }));
    } finally {
      rmdirSync(lock);
    }
  } catch (error) {
    if (error instanceof Error && /^customer_staging_[a-z0-9_]+$/u.test(error.message)) throw error;
    throw new Error("customer_staging_inspect_state");
  }
}

type Inventory = Awaited<ReturnType<typeof customerStagingInventory>>;

/** The authority switch closes the old host's ability to verify or launch.
 * A registration or task that raced the last read is kept, never migrated.
 * Reconcile it while the two sides cannot launch, before proceeding. */
export async function readCustomerUpdate(
  get: Read, accountId: string, pin: Row, operation: "code-only" | StagingImageChange,
  before: Inventory, role: PrivateRole, activated: string, bundleDigest: string,
) {
  const rotating = typeof operation === "object";
  try {
    const after = await inventory(get, accountId, pin, operation);
    const target = before.rotation?.target;
    const config = (target ?? before.config)[role];
    const other: PrivateRole = role === "host" ? "authority" : "host";
    check(after.current[role] === activated && activated !== before.current[role] &&
      after.current[other] === before.current[other] &&
      after.platformVersion === before.platformVersion &&
      after.computeVersion === before.computeVersion &&
      isDeepStrictEqual(after.config, { ...before.config, [role]: config }) &&
      (!rotating || (before.rotation?.step === role &&
        after.rotation?.step === (role === "authority" ? "host" : "web"))), "code_incomplete");
    const updated = await active(get, config.name);
    check(updated.id === activated && updated.message === "customer staging " + bundleDigest, "code_identity");
    return updated;
  } catch (error) {
    if (!rotating) throw error;
    throw new Error("customer_staging_image_switched_reconcile_before_continuing");
  }
}

function readOperatorPin(file: string) {
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
    stat.size < 16384 && !realpathSync(file).startsWith(root + sep), "operator_pin");
  return row(JSON.parse(readFileSync(file, "utf8")));
}

/** Change code or rotate the existing image, never both in the same
 * operation. This path cannot bootstrap a Worker or register a user. */
export async function runCustomerStagingCode(args: string[]) {
  const [action, roleFlag, roleValue, pinFlag, file] = args;
  const rotate = action === "image-plan" || action === "image-update";
  const plan = action === "code-plan" || action === "image-plan";
  const update = rotate ? "image-update" : "code-update";
  const nextFile = rotate ? args[6] : undefined;
  if (rotate) check(args[5] === "--next-pin" && nextFile && isAbsolute(nextFile) &&
    nextFile !== file, "image_arguments");
  const tail = args.slice(rotate ? 7 : 5);
  const [predecessorFlag, predecessor, confirmationFlag, confirmation, reviewerFlag, reviewer] = tail;
  check((plan && tail.length === 0 || action === update && tail.length === 6 &&
    predecessorFlag === "--predecessor" && uuid.test(predecessor ?? "") &&
    confirmationFlag === "--confirmation" && image.test(confirmation ?? "") &&
    reviewerFlag === "--reviewer" && /^operator:[a-zA-Z0-9._@-]{3,128}$/u.test(reviewer ?? "")) &&
    roleFlag === "--role" && (roleValue === "authority" || roleValue === "host") &&
    pinFlag === "--pin" && file && isAbsolute(file), "code_arguments");
  const role = roleValue as PrivateRole;
  try {
    const pin = readOperatorPin(file);
    const operation = nextFile ? { nextPin: readOperatorPin(nextFile) } : "code-only" as const;
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    check(account && /^[0-9a-f]{32}$/u.test(account) && account === pin.accountId &&
      token && /^[!-~]{1,4096}$/u.test(token), "credentials");
    const commit = committedSource();
    const get = reader(account, token);
    const [bytes, before] = await Promise.all([bundle(role), inventory(get, account, pin, operation)]);
    check(before.current.authority && before.current.host, "code_requires_existing_pair");
    check(rotate ? before.rotation?.step === role : !before.rotation, "image_step");
    const target = before.rotation?.target;
    const config = (target ?? before.config)[role];
    const prior = await active(get, config.name);
    check(prior.id === before.current[role], "code_predecessor_changed");
    const priorMessage = reviewedPrivateBundle(prior);
    // Confirm that the existing Worker has the expected handler role before
    // even preparing an update. Every other setting is read back unchanged.
    assertCustomerCodeOnlyVersion(prior, prior, role);
    const candidateDigest = sha(bytes);
    const sameBundle = priorMessage === "customer staging " + candidateDigest;
    check(rotate ? sameBundle : !sameBundle, rotate ? "image_requires_same_code" : "code_unchanged");
    const accountChange = target && role === "authority" ? {
      legacy: before.config.authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER,
      pair: target.authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER,
    } : undefined;
    const hostImage = target && role === "host" ? {
      accountId: account, priorDigest: before.config.host.vars.CUSTOMER_RUNNER_IMAGE_DIGEST,
      nextDigest: target.host.vars.CUSTOMER_RUNNER_IMAGE_DIGEST,
    } : undefined;
    const candidate = { get, role, prior, account: accountChange, hostImage };
    const seal = sha(stableStringify({ update, role, commit, candidateDigest, before, prior }));
    if (plan) {
      await upload(config, bytes, account, token, undefined, candidate);
      return console.log(JSON.stringify({ action: update, role, commit,
        predecessor: prior.id, priorBundle: priorMessage.slice("customer staging ".length),
        candidateBundle: candidateDigest, confirmation: seal }));
    }
    check(predecessor === prior.id && confirmation === seal, "code_changed");
    const lockRoot = join(homedir(), ".local", "state", "takos");
    mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
    const lock = join(lockRoot, "customer-container-staging.lock");
    mkdirSync(lock, { mode: 0o700 });
    try {
      const preflight = async () => {
        check(committedSource() === commit &&
          isDeepStrictEqual(await inventory(get, account, pin, operation), before) &&
          isDeepStrictEqual(await active(get, config.name), prior), "code_drift");
      };
      const activated = await upload(config, bytes, account, token, preflight, candidate);
      check(activated, "code_activation_unknown_inspect_before_retry");
      const updated = await readCustomerUpdate(get, account, pin, operation, before, role, activated, candidateDigest);
      if (accountChange) assertCustomerAccountVersion(prior, updated, accountChange.legacy, accountChange.pair);
      else if (hostImage) assertCustomerHostImageVersion(prior, updated, hostImage);
      else assertCustomerCodeOnlyVersion(prior, updated, role);
      console.log(JSON.stringify({ stage: role, predecessor: prior.id,
        version: updated.id, bundle: candidateDigest, status: rotate ? "private-image-ready" : "private-code-ready",
        reviewer, commit, confirmation: seal }));
    } finally {
      rmdirSync(lock);
    }
  } catch (error) {
    if (error instanceof Error && /^customer_staging_[a-z0-9_]+$/u.test(error.message)) throw error;
    throw new Error("customer_staging_inspect_state");
  }
}

/** Deliberate one-way opt-in from the original Workspace pin to the exact
 * Workspace + personal-account pair. The Host Worker and its image stay put. */
export async function runCustomerStagingAccount(args: string[]) {
  const [action, roleFlag, role, pinFlag, file, predecessorFlag, predecessor,
    confirmationFlag, confirmation, reviewerFlag, reviewer] = args;
  const plan = action === "account-plan";
  check((plan && args.length === 5 || action === "account-update" && args.length === 11 &&
    predecessorFlag === "--predecessor" && uuid.test(predecessor ?? "") &&
    confirmationFlag === "--confirmation" && image.test(confirmation ?? "") &&
    reviewerFlag === "--reviewer" && /^operator:[a-zA-Z0-9._@-]{3,128}$/u.test(reviewer ?? "")) &&
    roleFlag === "--role" && role === "authority" && pinFlag === "--pin" &&
    file && isAbsolute(file), "account_arguments");
  try {
    const stat = lstatSync(file);
    check(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
      stat.size < 16384 && !realpathSync(file).startsWith(root + sep), "operator_pin");
    const rawPin = row(JSON.parse(readFileSync(file, "utf8")));
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    check(account && /^[0-9a-f]{32}$/u.test(account) && account === rawPin.accountId &&
      token && /^[!-~]{1,4096}$/u.test(token), "credentials");
    const commit = committedSource();
    const get = reader(account, token);
    const [bytes, before] = await Promise.all([bundle("authority"), inventory(get, account, rawPin)]);
    check(before.current.authority && before.current.host &&
      before.config.authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER === JSON.stringify(rawPin),
    "account_requires_legacy");
    const db = before.config.authority.d1_databases[0]!.database_id;
    const { pin, connection } = await verifiedPin(get, account, rawPin, db);
    const pair = await verifiedAccountPair(get, db, pin, connection);
    const candidateConfig = customerStagingWorkers(pair, db).authority;
    const legacy = before.config.authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER;
    const paired = candidateConfig.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER;
    const prior = await active(get, authority);
    const candidateDigest = sha(bytes);
    check(prior.id === before.current.authority &&
      reviewedPrivateBundle(prior) === "customer staging " + candidateDigest,
    "account_requires_same_code");
    assertCustomerCodeOnlyVersion(prior, prior, "authority");
    const seal = sha(stableStringify({ action: "account-update", commit, candidateDigest,
      before, prior, pair }));
    const candidate = { get, role: "authority" as const, prior, account: { legacy, pair: paired } };
    if (plan) {
      await upload(candidateConfig, bytes, account, token, undefined, candidate);
      return console.log(JSON.stringify({ action: "account-update", role: "authority", commit,
        predecessor: prior.id, pairProfile: pair[1].profileId,
        candidateBundle: candidateDigest, confirmation: seal }));
    }
    check(predecessor === prior.id && confirmation === seal, "account_changed");
    const lockRoot = join(homedir(), ".local", "state", "takos");
    mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
    const lock = join(lockRoot, "customer-container-staging.lock");
    mkdirSync(lock, { mode: 0o700 });
    try {
      const preflight = async () => {
        check(committedSource() === commit &&
          isDeepStrictEqual(await inventory(get, account, rawPin), before) &&
          isDeepStrictEqual(await active(get, authority), prior) &&
          isDeepStrictEqual(await verifiedAccountPair(get, db, pin, connection), pair), "account_drift");
      };
      await upload(candidateConfig, bytes, account, token, preflight, candidate);
      const after = await inventory(get, account, rawPin);
      check(after.current.authority && after.current.authority !== prior.id &&
        after.current.host === before.current.host &&
        after.platformVersion === before.platformVersion &&
        after.computeVersion === before.computeVersion &&
        isDeepStrictEqual(after.config, customerStagingWorkers(pair, db)), "account_incomplete");
      const updated = await active(get, authority);
      check(updated.id === after.current.authority &&
        updated.message === "customer staging " + candidateDigest, "account_identity");
      assertCustomerAccountVersion(prior, updated, legacy, paired);
      console.log(JSON.stringify({ stage: "authority", predecessor: prior.id,
        version: updated.id, pairProfile: pair[1].profileId, status: "private-account-ready",
        reviewer, commit, confirmation: seal }));
    } finally {
      rmdirSync(lock);
    }
  } catch (error) {
    if (error instanceof Error && /^customer_staging_[a-z0-9_]+$/u.test(error.message)) throw error;
    throw new Error("customer_staging_inspect_state");
  }
}

/** Remove only the most recent, unadopted private execution offer.
 * Restore the immutable version that was serving immediately beforehand.
 * This does not edit any bindings, registrations, or data in place. */
export async function restoreCustomerStaging(args: string[]) {
  const [failed, previous, reviewer] = args;
  const id = process.env.CLOUDFLARE_ACCOUNT_ID, token = process.env.CLOUDFLARE_API_TOKEN;
  check(args.length === 3 && failed && previous && uuid.test(failed) && uuid.test(previous) &&
    failed !== previous && reviewer && /^operator:[a-zA-Z0-9._@-]{3,128}$/u.test(reviewer) &&
    id && /^[a-f0-9]{32}$/u.test(id) && token && /^[!-~]{1,4096}$/u.test(token), "restore_arguments");
  const get = reader(id, token);
  const scope = "/workers/scripts/" + platform;
  const fence = async () => {
    const deployments = rows(row(await get(scope + "/deployments")).deployments);
    for (const [index, wanted] of [failed, previous].entries()) {
      const versions = rows(deployments[index]?.versions);
      check(versions.length === 1 && versions[0]?.version_id === wanted &&
        versions[0].percentage === 100, "restore_traffic");
    }
  };
  await fence();
  const [now, prior] = await Promise.all([failed, previous].map(v => get(scope + "/versions/" + v).then(row)));
  check(now?.id === failed && prior?.id === previous && typeof now.number === "number" &&
    prior.number === now.number - 1, "restore_history");
  for (const version of [now, prior]) {
    const annotations = row(version.annotations);
    check(/^takosumi-platform-staging-code sha256:[a-f0-9]{64}$/u.test(String(annotations["workers/message"])) &&
      /^tks-stg-code-[a-f0-9]{32}$/u.test(String(annotations["workers/tag"])), "restore_tag");
  }
  const { databaseId, profileId } = customerRestoreScope(now, prior, id);
  const query = rows(await get("/d1/database/" + databaseId + "/query", {
    sql: "select count(*) AS count from customer_runner_registrations where profile_id=? and status='active'",
    params: [profileId],
  }));
  check(query[0]?.success === true && rows(query[0].results)[0]?.count === 0, "active_registration");
  await fence();
  const result = spawnSync(join(root, "node_modules/.bin/wrangler"), [
    "versions", "deploy", previous + "@100%", "--name", platform, "--yes",
    "--message", "Restore staging before optional customer execution",
  ], { cwd: import.meta.dir, encoding: "utf8", timeout: 120_000, env: {
    HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
    CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false",
    CLOUDFLARE_ACCOUNT_ID: id, CLOUDFLARE_API_TOKEN: token,
  } });
  check(result.status === 0 && (await active(get, platform)).id === previous, "restore_unknown");
  console.log(JSON.stringify({ restored: previous, reviewer, disconnected: failed }));
}

export function customerRestoreScope(now: Row, prior: Row, id: string) {
  const current = row(now.resources), former = row(prior.resources);
  check(isDeepStrictEqual(current.script_runtime, former.script_runtime), "restore_runtime");
  const before = rows(former.bindings), after = rows(current.bindings).map(value => ({ ...value }));
  const catalog = one(after, "name", "TAKOSUMI_CUSTOMER_RUNNERS");
  const binding = one(after, "name", "CUSTOMER_RUNNER_CLOUD_HOST");
  check(binding.type === "service" && binding.service === host && catalog.type === "plain_text" &&
    typeof catalog.text === "string" && one(before, "name", "TAKOSUMI_ENVIRONMENT").text === "staging" &&
    one(before, "name", "TAKOSUMI_ENABLED_RUNNER_PROFILES").text === "opentofu-default", "restore_scope");
  const raw = rows(JSON.parse(catalog.text));
  const databaseId = one(before, "name", "TAKOSUMI_CONTROL_DB").id;
  check(raw.length === 1 && raw[0]?.launchAuthority === mode && raw[0].accountId === id &&
    raw[0].kind === "cloudflare" && raw[0].serviceBindingName === binding.name &&
    typeof raw[0].profileId === "string" && /^oci-[0-9a-f]{64}$/u.test(raw[0].profileId) &&
    typeof databaseId === "string" && uuid.test(databaseId), "restore_pin");
  const enabled = one(after, "name", "TAKOSUMI_ENABLED_RUNNER_PROFILES");
  const pins = ["TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST", "TAKOSUMI_RUNNER_ARTIFACT_DIGEST",
    "TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST"];
  const found = after.filter(item => pins.includes(String(item.name)));
  if (found.length > 0) {
    const digest = String(row(now.annotations)["workers/message"]).split(" ").at(-1)!;
    const executor = String(one(before, "name", "TAKOSUMI_TAKOFORM_RUNNER_IMAGE").text).split("@").at(-1)!;
    check(image.test(digest) && image.test(executor) && found.length === 3 &&
      pins.every((key, i) => isDeepStrictEqual(one(after, "name", key),
        { name: key, type: "plain_text", text: i === 2 ? executor : digest })), "restore_artifacts");
  }
  check(enabled.text === "opentofu-default," + raw[0].profileId &&
    after.length === before.length + 2 + found.length, "restore_profiles");
  enabled.text = "opentofu-default";
  for (const item of before) check(isDeepStrictEqual(one(after, "name", item.name), item), "restore_delta");
  return { databaseId, profileId: raw[0].profileId };
}
