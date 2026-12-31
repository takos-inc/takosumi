/** ADR 0045 staging-only topology boundary. No provider or filesystem access. */
const protectedTypes = new Set(["d1", "r2_bucket", "durable_object_namespace"]);
const protectedNames = new Set([
  "TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB",
  "R2_ARTIFACTS", "R2_SOURCE", "R2_STATE", "R2_BACKUPS",
  "COORDINATION", "RUN_OWNER", "RUNNER",
]);
const owner = {
  name: "TAKOSUMI_CAPSULE_OWNER_SUBJECT", type: "service",
  service: "takosumi-auth-staging", environment: "production",
  entrypoint: "CapsuleOwnerSubject",
} as const;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bindings(value: unknown): readonly Record<string, unknown>[] {
  if (!object(value) || !object(value.resources) || !Array.isArray(value.resources.bindings) ||
    value.resources.bindings.some((entry: unknown) => !object(entry) || typeof entry.name !== "string")) {
    throw new Error("platform_stage_topology_version_invalid");
  }
  const entries = value.resources.bindings as Record<string, unknown>[];
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) {
    throw new Error("platform_stage_topology_version_invalid");
  }
  return entries;
}

export function assertStageTopologyTarget(source: string): void {
  const config = Bun.TOML.parse(source) as Record<string, unknown>;
  if (!object(config.vars) || config.name !== "takosumi-staging" ||
    config.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
    config.vars.TAKOSUMI_SHARED_AUTH_ISSUER !== "https://auth-staging.takos.jp" ||
    typeof config.vars.TAKOSUMI_SHARED_AUTH_CLIENT_ID !== "string" ||
    !config.vars.TAKOSUMI_SHARED_AUTH_CLIENT_ID ||
    typeof config.vars.TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST !== "string" ||
    !config.vars.TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST ||
    config.vars.TAKOSUMI_RUN_QUOTA_MAX_PER_DAY !== undefined ||
    config.vars.TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH !== undefined ||
    config.vars.TAKOSUMI_PLATFORM_EXTENSIONS !== "[]" ||
    config.workers_dev !== false || config.preview_urls !== false ||
    config.containers !== undefined ||
    !Array.isArray(config.services) || config.services.length !== 1 ||
    !object(config.services[0]) ||
    Object.entries(owner).some(([key, value]) => key !== "name" && key !== "type" && key !== "environment" && config.services[0][key] !== value) ||
    config.services[0].binding !== owner.name ||
    !Array.isArray(config.d1_databases) || config.d1_databases.length !== 2 ||
    !Array.isArray(config.r2_buckets) || config.r2_buckets.length !== 4 ||
    !object(config.durable_objects) || !Array.isArray(config.durable_objects.bindings) ||
    config.durable_objects.bindings.length !== 3) {
    throw new Error("platform_stage_topology_target_invalid");
  }
  const names = [
    ...config.d1_databases.map((entry: unknown) => object(entry) ? entry.binding : undefined),
    ...config.r2_buckets.map((entry: unknown) => object(entry) ? entry.binding : undefined),
    ...config.durable_objects.bindings.map((entry: unknown) => object(entry) ? entry.name : undefined),
  ];
  if (names.length !== protectedNames.size || names.some((name) => !protectedNames.has(String(name))) ||
    new Set(names).size !== names.length) throw new Error("platform_stage_topology_target_invalid");
}

/** Before upload and after activation, require the same real storage identities. */
export function assertStageTopologyProtectedBindings(before: unknown, after: unknown): void {
  const old = bindings(before);
  const next = bindings(after);
  for (const name of protectedNames) {
    const left = old.find((entry) => entry.name === name);
    const right = next.find((entry) => entry.name === name);
    if (!left || !right || !protectedTypes.has(String(left.type)) ||
      JSON.stringify(left) !== JSON.stringify(right)) {
      throw new Error("platform_stage_topology_storage_identity_changed");
    }
  }
  const oldAllowlist = old.find((entry) => entry.name === "TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST");
  const nextAllowlist = next.find((entry) => entry.name === "TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST");
  if (!oldAllowlist || oldAllowlist.type !== "plain_text" ||
    JSON.stringify(oldAllowlist) !== JSON.stringify(nextAllowlist)) {
    throw new Error("platform_stage_topology_allowlist_changed");
  }
  const services = next.filter((entry) => entry.type === "service");
  if (services.length !== 1 || Object.entries(owner).some(([key, value]) => services[0]?.[key] !== value)) {
    throw new Error("platform_stage_topology_service_invalid");
  }
  for (const retired of ["HOSTED", "TAKOSUMI_BILLING", "TAKOSUMI_RUN_QUOTA_MAX_PER_DAY", "TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH"]) {
    if (next.some((entry) => entry.name === retired)) throw new Error("platform_stage_topology_retired_binding_present");
  }
  const oldSecrets = old.filter((entry) => entry.type === "secret_text").map((entry) => entry.name).sort();
  const nextSecrets = next.filter((entry) => entry.type === "secret_text").map((entry) => entry.name).sort();
  const added = ["TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET", "TAKOSUMI_SHARED_AUTH_SESSION_SECRET"];
  if (JSON.stringify([...new Set([...oldSecrets, ...added])].sort()) !== JSON.stringify(nextSecrets)) {
    throw new Error("platform_stage_topology_secret_set_changed");
  }
  const runtime = object(after) && object(after.resources) ? after.resources.script_runtime : undefined;
  if (!object(runtime) || (runtime.containers !== undefined &&
    (!Array.isArray(runtime.containers) || runtime.containers.length !== 0))) {
    throw new Error("platform_stage_topology_container_retained");
  }
}
