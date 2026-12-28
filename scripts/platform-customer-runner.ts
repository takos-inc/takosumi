/** The one explicitly enrolled private Cloudflare customer Runner in staging. */
import { parseEnabledRunnerProfileIds } from "../core/domains/deploy-control/runner_profiles.ts";
import type { CustomerCloudflareRunnerEnvPin } from "../worker/src/customer_runner_env.ts";
import { AUTH_STAGING_ISSUER } from "../deploy/accounts-cloudflare/src/staging-target.ts";

export const CUSTOMER_RUNNER_HOST_SERVICE = "takosumi-customer-container-staging";
export const CUSTOMER_RUNNER_AUTHORITY_SERVICE = "takosumi-customer-authority-staging";
export const CUSTOMER_RUNNER_PLATFORM_BINDING = "CUSTOMER_RUNNER_CLOUD_HOST";
const HOST_BINDING = { binding: CUSTOMER_RUNNER_PLATFORM_BINDING, service: CUSTOMER_RUNNER_HOST_SERVICE } as const;
const PIN_KEYS = ["kind", "launchAuthority", "profileId", "connectionId", "ownerAccountId",
  "workspaceId", "executorId", "imageDigest", "accountId", "imageName", "instance",
  "serviceBindingName", "label"] as const;
const ACCOUNT_PIN_KEYS = [...PIN_KEYS, "registrationScope"] as const;
export type CustomerRunnerPinSet = readonly [CustomerCloudflareRunnerEnvPin] |
  readonly [CustomerCloudflareRunnerEnvPin, CustomerCloudflareRunnerEnvPin];
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const HEX32 = /^[a-f0-9]{32}$/u;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;
const PROFILE = /^oci-[a-f0-9]{64}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const WEB_RUNNER_IMAGE = /^ghcr\.io\/takos-inc\/takosumi-runner@(sha256:[a-f0-9]{64})$/u;

function invalid(): never { throw new Error("platform_customer_runner_config_invalid"); }
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => same(item, right[i]));
  }
  if (!object(left) || !object(right)) return false;
  const keys = Object.keys(left).sort();
  return same(keys, Object.keys(right).sort()) && keys.every(key => same(left[key], right[key]));
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return same(Object.keys(value).sort(), [...keys].sort());
}
function id(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function checkedPins(value: unknown): CustomerRunnerPinSet {
  if (!Array.isArray(value) || (value.length !== 1 && value.length !== 2) ||
    !object(value[0]) || !exactKeys(value[0], PIN_KEYS)) invalid();
  const pin = value[0];
  if (pin.kind !== "cloudflare" || pin.launchAuthority !== "private-container-host-v1" ||
    typeof pin.profileId !== "string" || !PROFILE.test(pin.profileId) ||
    !id(pin.connectionId) || !id(pin.ownerAccountId) || !id(pin.workspaceId) ||
    pin.executorId !== "customer.cloudflare" ||
    typeof pin.imageDigest !== "string" || !DIGEST.test(pin.imageDigest) ||
    typeof pin.accountId !== "string" || !HEX32.test(pin.accountId) ||
    pin.imageName !== "runner" || pin.instance !== "standard-1" ||
    pin.serviceBindingName !== HOST_BINDING.binding || pin.label !== "Cloudflare Containers") invalid();
  if (value.length === 2) {
    const account = value[1];
    if (!object(account) || !exactKeys(account, ACCOUNT_PIN_KEYS) ||
      typeof account.profileId !== "string" || !PROFILE.test(account.profileId) ||
      account.profileId === pin.profileId || account.executorId !== "customer.cloudflare.account" ||
      account.registrationScope !== "account" ||
      !same(account, { ...pin, profileId: account.profileId,
        executorId: "customer.cloudflare.account", registrationScope: "account" })) invalid();
  }
  return value as CustomerRunnerPinSet;
}

/** Reject foreign registrations, extra keys and noncanonical JSON before readback. */
export function customerRunnerPinsFromConfig(config: unknown, environment: "staging" | "production"):
  CustomerRunnerPinSet | undefined {
  if (!object(config)) invalid();
  const vars = object(config.vars) ? config.vars : {};
  const services = Array.isArray(config.services) ? config.services as unknown[] : [];
  const matches = services.filter(entry => object(entry) &&
    (entry.binding === HOST_BINDING.binding || entry.service === HOST_BINDING.service));
  const raw = vars.TAKOSUMI_CUSTOMER_RUNNERS;
  if (raw === undefined && matches.length === 0) return undefined;
  if (!object(config.vars) || !Array.isArray(config.services) ||
    environment !== "staging" || matches.length !== 1 || !same(matches[0], HOST_BINDING) ||
    typeof raw !== "string" || raw.length > 32_768 || vars.TAKOSUMI_RUNNER_HOST_COMPOSITION !== undefined ||
    vars.TAKOSUMI_ENVIRONMENT !== "staging" || vars.TAKOSUMI_SHARED_AUTH_ISSUER !== AUTH_STAGING_ISSUER ||
    vars.TAKOSUMI_TAKOFORM_RUNNER_MODE !== "required" || vars.TAKOSUMI_FORBID_LOCAL_EXEC !== "true" ||
    config.workers_dev !== false || config.preview_urls !== false || config.containers !== undefined) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { invalid(); }
  if (JSON.stringify(parsed) !== raw) invalid();
  const pins = checkedPins(parsed);
  if (vars.TAKOSUMI_ENABLED_RUNNER_PROFILES !== undefined) {
    if (typeof vars.TAKOSUMI_ENABLED_RUNNER_PROFILES !== "string") invalid();
    let enabled: readonly string[];
    try { enabled = parseEnabledRunnerProfileIds(vars.TAKOSUMI_ENABLED_RUNNER_PROFILES); }
    catch { invalid(); }
    if (pins.some(pin => enabled.filter(value => value === pin.profileId).length !== 1)) invalid();
  } else if (pins.length === 2) invalid();
  return pins;
}

/** Existing consumers inspect the fixed Workspace pin; the set is always validated. */
export function customerRunnerPinFromConfig(config: unknown, environment: "staging" | "production"):
  CustomerCloudflareRunnerEnvPin | undefined {
  return customerRunnerPinsFromConfig(config, environment)?.[0];
}

/** Candidate may attach a pin or rotate the enrolled pair to the serving image. */
export function customerRunnerPredecessorSource(target: string, previous: string): string {
  let before: unknown, after: unknown;
  try { before = Bun.TOML.parse(previous); after = Bun.TOML.parse(target); } catch { invalid(); }
  if (!object(before) || !object(before.vars) || !Array.isArray(before.services) ||
    !object(after) || !object(after.vars) || !Array.isArray(after.services)) invalid();
  const oldPins = customerRunnerPinsFromConfig(before, "staging");
  const newPins = customerRunnerPinsFromConfig(after, "staging");
  if (!newPins) invalid();
  let rotation = false;
  if (!oldPins) {
    if (newPins.length !== 1 || Object.hasOwn(before.vars, "TAKOSUMI_CUSTOMER_RUNNERS") ||
      before.services.some(entry => object(entry) &&
        (entry.binding === HOST_BINDING.binding || entry.service === HOST_BINDING.service))) invalid();
  } else if (oldPins.length === 1) {
    if (newPins.length !== 2 || !same(oldPins[0], newPins[0]) ||
      !same(before.services, after.services)) invalid();
  } else {
    if (newPins.length !== 2 || !same(before.services, after.services) ||
      oldPins[0].imageDigest === newPins[0].imageDigest ||
      oldPins.some(old => newPins.some(next => old.profileId === next.profileId)) ||
      oldPins.some((old, index) => !same(old, {
        ...newPins[index], profileId: old.profileId, imageDigest: old.imageDigest,
      }))) invalid();
    const webImage = after.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE;
    if (typeof webImage !== "string" ||
      WEB_RUNNER_IMAGE.exec(webImage)?.[1] !== newPins[0].imageDigest) invalid();
    rotation = true;
  }
  const priorEnabled = before.vars.TAKOSUMI_ENABLED_RUNNER_PROFILES;
  const nextEnabled = after.vars.TAKOSUMI_ENABLED_RUNNER_PROFILES;
  let expectedEnabled: string | undefined;
  if (priorEnabled !== undefined) {
    if (typeof priorEnabled !== "string" || typeof nextEnabled !== "string") invalid();
    try {
      const priorIds = [...parseEnabledRunnerProfileIds(priorEnabled)];
      expectedEnabled = rotation
        ? priorIds.map(id => id === oldPins![0].profileId ? newPins[0].profileId :
          id === oldPins![1]!.profileId ? newPins[1]!.profileId : id).join(",")
        : [...priorIds, oldPins ? newPins[1]!.profileId : newPins[0].profileId].join(",");
    }
    catch { invalid(); }
  } else if (oldPins) invalid();
  if (nextEnabled !== expectedEnabled) invalid();
  const vars = { ...after.vars };
  if (oldPins) vars.TAKOSUMI_CUSTOMER_RUNNERS = before.vars.TAKOSUMI_CUSTOMER_RUNNERS;
  else delete vars.TAKOSUMI_CUSTOMER_RUNNERS;
  if (priorEnabled === undefined) delete vars.TAKOSUMI_ENABLED_RUNNER_PROFILES;
  else vars.TAKOSUMI_ENABLED_RUNNER_PROFILES = priorEnabled;
  const services = oldPins ? after.services : after.services.filter(entry => !same(entry, HOST_BINDING));
  if (!same(before, { ...after, vars, services })) invalid();
  return previous;
}

export function customerRunnerPlatformControlDatabase(config: unknown): string {
  if (!object(config) || !Array.isArray(config.d1_databases)) invalid();
  const matches = config.d1_databases.filter(entry => object(entry) && entry.binding === "TAKOSUMI_CONTROL_DB");
  const database = matches[0];
  if (matches.length !== 1 || !object(database) || typeof database.database_id !== "string" ||
    !UUID.test(database.database_id)) invalid();
  return database.database_id;
}

function bindings(value: unknown, version: string): Record<string, unknown>[] | undefined {
  if (!object(value) || value.id !== version || !object(value.resources) ||
    !object(value.resources.script) || !same(value.resources.script.handlers, ["fetch"]) ||
    !Array.isArray(value.resources.bindings) || !value.resources.bindings.every(object)) return;
  return value.resources.bindings as Record<string, unknown>[];
}
function named(entries: Record<string, unknown>[]): Map<string, Record<string, unknown>> | undefined {
  const output = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (typeof entry.name !== "string" || output.has(entry.name)) return;
    output.set(entry.name, entry);
  }
  return output;
}
function plain(value: Record<string, unknown> | undefined, text: string): boolean {
  return Boolean(value && same(value, { name: value.name, type: "plain_text", text }));
}

/** Immutable, privately deployed dependencies; no customer identifier is logged. */
export function assertCustomerRunnerDependencyVersions(input: {
  host: unknown;
  hostVersion: string;
  authority: unknown;
  authorityVersion: string;
  pin: CustomerCloudflareRunnerEnvPin | CustomerRunnerPinSet;
  controlDatabaseId: string;
}): void {
  const fail = () => { throw new Error("platform_customer_runner_dependency_invalid"); };
  const { host, hostVersion, authority, authorityVersion, pin, controlDatabaseId } = input;
  let workspacePin: CustomerCloudflareRunnerEnvPin;
  try { workspacePin = checkedPins(Array.isArray(pin) ? pin : [pin])[0]; }
  catch { fail(); }
  if (!UUID.test(hostVersion) || !UUID.test(authorityVersion) || !UUID.test(controlDatabaseId)) fail();
  const hostBindings = bindings(host, hostVersion);
  const authorityBindings = bindings(authority, authorityVersion);
  if (!hostBindings || !authorityBindings || hostBindings.length !== 8 || authorityBindings.length !== 2) fail();
  const hosted = named(hostBindings);
  const owned = named(authorityBindings);
  if (!hosted || !owned || !object(host) || !object(host.resources) || !object(host.resources.script) ||
    !Array.isArray(host.resources.script.named_handlers) ||
    !same(host.resources.script.named_handlers, [{ name: "CustomerRunnerHostObject", handlers: ["class"] }])) fail();
  if (!object(host.resources.script_runtime) ||
    !same(host.resources.script_runtime.containers, [{
      class_name: "CustomerRunnerHostObject", name: CUSTOMER_RUNNER_HOST_SERVICE,
      images: { runner: `registry.cloudflare.com/${workspacePin.accountId}/takoserver-staging-runner@${workspacePin.imageDigest}` },
    }]) || !object(authority) || !object(authority.resources) || !object(authority.resources.script) ||
    (authority.resources.script.named_handlers !== undefined &&
      !same(authority.resources.script.named_handlers, []))) fail();
  const durable = hosted.get("CUSTOMER_RUNNER_DO");
  if (!same(hosted.get("CUSTOMER_RUNNER_OWNER"), { name: "CUSTOMER_RUNNER_OWNER", type: "service",
    service: CUSTOMER_RUNNER_AUTHORITY_SERVICE, environment: "production" }) ||
    !object(durable) || !exactKeys(durable, ["name", "type", "class_name", "namespace_id"]) ||
    durable.type !== "durable_object_namespace" || durable.class_name !== "CustomerRunnerHostObject" ||
    typeof durable.namespace_id !== "string" || !HEX32.test(durable.namespace_id) ||
    !plain(hosted.get("CUSTOMER_RUNNER_ACCOUNT_ID"), workspacePin.accountId) ||
    !plain(hosted.get("CUSTOMER_RUNNER_IMAGE_NAME"), "runner") ||
    !plain(hosted.get("CUSTOMER_RUNNER_IMAGE_DIGEST"), workspacePin.imageDigest) ||
    !plain(hosted.get("CUSTOMER_RUNNER_INSTANCE"), "standard-1") ||
    !plain(hosted.get("CUSTOMER_RUNNER_LAUNCH_AUTHORITY"), "private-container-host-v1") ||
    !plain(hosted.get("CUSTOMER_RUNNER_ENABLE_INTERNET"), "true")) fail();
  if (!same(owned.get("TAKOSUMI_CONTROL_DB"), { name: "TAKOSUMI_CONTROL_DB", type: "d1",
    database_id: controlDatabaseId, id: controlDatabaseId }) ||
    !plain(owned.get("TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER"), JSON.stringify(pin))) fail();
}
