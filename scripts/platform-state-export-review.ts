/** Exact additive config boundary for the staging frozen-State review namespace. */
type Table = Record<string, unknown>;

const invalid = () => new Error("platform_state_export_review_transition_invalid");
const object = (value: unknown): value is Table =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const same = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length &&
    left.every((entry, index) => same(entry, right[index]));
  if (!object(left) || !object(right)) return false;
  const keys = Object.keys(left).sort();
  return same(keys, Object.keys(right).sort()) && keys.every(key => same(left[key], right[key]));
};

// Staging only. Never follow an unexpected redirect with Access credentials.
// The synthetic identifiers are never used to look up a real owner's State.
export async function verifyStateExportReviewReadback(
  expectedVersion: string, enabled: boolean, headers: Record<string, string>,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  const origin = "https://app-staging.takosumi.com";
  const token = "takosumi.state-export.v1";
  const path = "/account/state-export";
  const invalidRead = () => new Error("platform_state_export_review_public_readback_invalid");
  const read = async (suffix: string, status: number) => {
    const response = await fetcher(origin + suffix, {
      headers, redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== status || response.headers.get("x-takosumi-version-id") !== expectedVersion) {
      await response.body?.cancel();
      throw invalidRead();
    }
    return response;
  };
  const discovery = await read("/.well-known/takosumi?include=capabilities", 200);
  const data: unknown = await discovery.json();
  if (!object(data) || data.product !== "takosumi" || !object(data.capabilities) ||
    !Array.isArray(data.capabilities.extensions) ||
    data.capabilities.extensions.filter(value => value === token).length !== Number(enabled) ||
    !object(data.endpoints)) throw invalidRead();
  // Discovery omits the map when there are no extension endpoints.
  const extensions = data.endpoints.extensions === undefined ? {} : data.endpoints.extensions;
  if (!object(extensions) || (enabled ? extensions[token] !== origin + path : Object.hasOwn(extensions, token))) {
    throw invalidRead();
  }
  const anonymous = await read(path + "?workspaceId=readback&capsuleId=readback", enabled ? 403 : 404);
  await anonymous.body?.cancel();
  const cache = anonymous.headers.get("cache-control")?.split(",").map(value => value.trim().toLowerCase());
  if (!cache?.includes("private") || !cache.includes("no-store")) throw invalidRead();
}

export type ReviewTransition = Readonly<{
  action: "register" | "enable" | "disable";
  target: string;
  limiter: string;
}>;

const optIn = "TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED";
const targetVar = "TAKOSUMI_STATE_EXPORT_TARGET";

/** The one irreversible operation creates an inert namespace. Changing
 * access after readback is a separate, flag-only staging transition. */
export function assertStateExportReviewConfigTransition(nextSource: string, priorSource: string): ReviewTransition {
  let before: Table, next: Table;
  try {
    before = Bun.TOML.parse(priorSource) as Table;
    next = Bun.TOML.parse(nextSource) as Table;
  } catch { throw invalid(); }
  if (!object(before.vars) || !object(next.vars) || before.workers_dev !== false ||
    before.preview_urls !== false || before.containers !== undefined || before.queues !== undefined ||
    before.dispatch_namespaces !== undefined || before.unsafe !== undefined) throw invalid();
  let action: ReviewTransition["action"] = "register";
  if (before.vars[optIn] !== undefined) {
    const priorFlag = before.vars[optIn];
    if ((priorFlag !== "true" && priorFlag !== "false") ||
      next.vars[optIn] !== (priorFlag === "true" ? "false" : "true") ||
      !same({ ...before, vars: { ...before.vars, [optIn]: next.vars[optIn] } }, next)) throw invalid();
    action = priorFlag === "true" ? "disable" : "enable";
  }
  if (!Array.isArray(next.migrations) || !Array.isArray(next.ratelimits) ||
    !object(next.durable_objects) || !Array.isArray(next.durable_objects.bindings)) throw invalid();
  // Check the same full v9 -> v10 structure on both follow-up transitions.
  const inert = { ...next, vars: { ...next.vars, [optIn]: "false" } };
  const legacyVars = { ...next.vars };
  delete legacyVars[targetVar];
  delete legacyVars[optIn];
  const predecessor = action === "register" ? before : {
    ...next, vars: legacyVars, ratelimits: next.ratelimits.slice(0, -1), migrations: next.migrations.slice(0, -1),
    durable_objects: { ...next.durable_objects, bindings: next.durable_objects.bindings.slice(0, -1) },
  };
  if (action === "register" && next.vars[optIn] !== "false") throw invalid();
  return { action, ...registration(predecessor, inert) };
}

function registration(before: Table, next: Table) {
  if (!object(before) || !object(next) || before.name !== "takosumi-staging" ||
    !object(before.vars) || !object(next.vars) || before.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
    next.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
    before.vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    before.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== "https://app-staging.takosumi.com" ||
    before.vars.TAKOSUMI_SHARED_AUTH_ISSUER !== "https://auth-staging.takos.jp" ||
    before.vars.TAKOSUMI_ACCOUNTS_ISSUER !== "https://auth-staging.takos.jp" ||
    before.vars.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE !== "predeployed" ||
    before.vars.TAKOSUMI_CONTROL_D1_SCHEMA_MODE !== "predeployed" ||
    before.vars.TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED !== undefined ||
    next.vars.TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED !== "false" ||
    !Array.isArray(before.services) || !Array.isArray(next.services) ||
    [...before.services, ...next.services].some(value => object(value) && value.binding === "HOSTED") ||
    before.services.filter(value => object(value) && same(value, {
      binding: "TAKOSUMI_FEDERATED_ASSERTION_ISSUER", service: "takosumi-auth-staging",
      entrypoint: "AccountsFederatedAssertion",
    })).length !== 1 ||
    before.vars.TAKOSUMI_STATE_EXPORT_TARGET !== undefined ||
    !Array.isArray(before.ratelimits) || before.ratelimits.length !== 4 ||
    !Array.isArray(next.ratelimits) || next.ratelimits.length !== 5 ||
    !object(before.durable_objects) || !object(next.durable_objects) ||
    !Array.isArray(before.durable_objects.bindings) || before.durable_objects.bindings.length !== 3 ||
    !Array.isArray(next.durable_objects.bindings) || next.durable_objects.bindings.length !== 4 ||
    !Array.isArray(before.migrations) || !Array.isArray(next.migrations) ||
    !object(before.migrations.at(-1)) || before.migrations.at(-1)!.tag !== "v9" ||
    next.migrations.length !== before.migrations.length + 1) throw invalid();
  const rateNames = before.ratelimits.map(value => object(value) ? value.name : undefined);
  const rateIds = before.ratelimits.map(value => object(value) ? value.namespace_id : undefined);
  const doNames = before.durable_objects.bindings.map(value => object(value) ? value.name : undefined);
  const migrationTags = before.migrations.map(value => object(value) ? value.tag : undefined);
  if (rateNames.some(value => typeof value !== "string") || new Set(rateNames).size !== 4 ||
    rateIds.some(value => typeof value !== "string") || new Set(rateIds).size !== 4 ||
    !same(doNames, ["COORDINATION", "RUN_OWNER", "RUNNER"]) ||
    migrationTags.some(value => typeof value !== "string") ||
    new Set(migrationTags).size !== migrationTags.length) throw invalid();
  const target = next.vars.TAKOSUMI_STATE_EXPORT_TARGET;
  const limiter = next.ratelimits.at(-1);
  const review = next.durable_objects.bindings.at(-1);
  const migration = next.migrations.at(-1);
  if (typeof target !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(target) ||
    !object(limiter) || limiter.name !== "STATE_EXPORT_LIMITER" ||
    typeof limiter.namespace_id !== "string" || !/^[1-9][0-9]*$/u.test(limiter.namespace_id) ||
    !same(Object.keys(limiter).sort(), ["name", "namespace_id", "simple"]) ||
    !object(limiter.simple) || !same(limiter.simple, { limit: 10, period: 60 }) ||
    before.ratelimits.some(value => object(value) && (value.name === limiter.name || value.namespace_id === limiter.namespace_id)) ||
    before.durable_objects.bindings.some(value => object(value) && value.name === "STATE_EXPORT_REVIEWS") ||
    !object(review) || !same(review, { name: "STATE_EXPORT_REVIEWS", class_name: "StateExportReviewObject" }) ||
    !object(migration) || !same(migration, { tag: "v10", new_sqlite_classes: ["StateExportReviewObject"] })) throw invalid();
  const stripped = { ...next, vars: { ...next.vars }, ratelimits: next.ratelimits.slice(0, -1),
    durable_objects: { ...next.durable_objects, bindings: next.durable_objects.bindings.slice(0, -1) },
    migrations: next.migrations.slice(0, -1) };
  delete stripped.vars.TAKOSUMI_STATE_EXPORT_TARGET;
  delete stripped.vars.TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED;
  if (!same(before, stripped)) throw invalid();
  return { target, limiter: limiter.namespace_id };
}

export function assertServingStateExportReviewClass(namedHandlers: readonly unknown[]): void {
  if (namedHandlers.filter(value => object(value) && value.name === "StateExportReviewObject" &&
    same(value.handlers, ["class"])).length !== 1) throw new Error("platform_state_export_review_class_not_serving");
}

/** Compare the immutable provider responses as well as the config.
 * Disabling export must preserve the v10 migration and its namespace. */
export function assertStateExportReviewVersionTransition(
  before: unknown, next: unknown, transition: ReviewTransition,
): void {
  if (!object(before) || !object(next) || !object(before.resources) || !object(next.resources) ||
    !Array.isArray(before.resources.bindings) || !Array.isArray(next.resources.bindings) ||
    !object(before.resources.script) || !object(next.resources.script) ||
    !object(before.resources.script_runtime) || !object(next.resources.script_runtime) ||
    before.resources.script_runtime.migration_tag !== (transition.action === "register" ? "v9" : "v10") ||
    next.resources.script_runtime.migration_tag !== "v10") throw invalid();
  const index = (bindings: unknown[]) => {
    const result = new Map<string, Table>();
    for (const value of bindings) {
      if (!object(value) || typeof value.name !== "string" || result.has(value.name)) throw invalid();
      result.set(value.name, value);
    }
    return result;
  };
  const prior = index(before.resources.bindings);
  const current = index(next.resources.bindings);
  const flag = (enabled: boolean) => ({ name: optIn, type: "plain_text", text: enabled ? "true" : "false" });
  if (transition.action === "register") {
    const binding = "STATE_EXPORT_REVIEWS";
    const review = current.get(binding);
    if (!review || !same(Object.keys(review).sort(), ["class_name", "name", "namespace_id", "type"]) ||
      review.type !== "durable_object_namespace" || review.class_name !== "StateExportReviewObject" ||
      typeof review.namespace_id !== "string" || !/^[0-9a-f]{32}$/u.test(review.namespace_id) ||
      [...prior.values()].some(value => value.namespace_id === review.namespace_id ||
        (value.type === "ratelimit" && value.namespace_id === transition.limiter))) throw invalid();
    if (["STATE_EXPORT_LIMITER", binding, optIn, targetVar].some(key => prior.has(key))) throw invalid();
    prior.set(binding, review);
    prior.set("STATE_EXPORT_LIMITER", { name: "STATE_EXPORT_LIMITER", type: "ratelimit",
      namespace_id: transition.limiter, simple: { limit: 10, period: 60 } });
    prior.set(targetVar, { name: targetVar, type: "plain_text", text: transition.target });
  } else if (!same(prior.get(optIn), flag(transition.action === "disable"))) throw invalid();
  prior.set(optIn, flag(transition.action === "enable"));
  if (prior.size !== current.size || [...prior].some(([name, binding]) => !same(binding, current.get(name))) ||
    !same({ ...before.resources.script, etag: next.resources.script.etag }, next.resources.script) ||
    !same({ ...before.resources.script_runtime, migration_tag: "v10" }, next.resources.script_runtime)) throw invalid();
}
