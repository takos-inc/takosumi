import { expect, test } from "bun:test";
import { runPlatformStageTopologyRelease, samePlatformWorkerUpload } from "../../scripts/platform-worker-release.ts";
import { assertStageTopologyProtectedBindings, assertStageTopologyTarget } from "../../scripts/platform-stage-topology.ts";

const storage = [
  { name: "TAKOSUMI_ACCOUNTS_DB", type: "d1", id: "a".repeat(32), database_id: "a".repeat(32) },
  { name: "TAKOSUMI_CONTROL_DB", type: "d1", id: "b".repeat(32), database_id: "b".repeat(32) },
  ...["R2_ARTIFACTS", "R2_SOURCE", "R2_STATE", "R2_BACKUPS"].map((name) => ({ name, type: "r2_bucket", bucket_name: name.toLowerCase() })),
  ...["COORDINATION", "RUN_OWNER", "RUNNER"].map((name) => ({ name, type: "durable_object_namespace", class_name: name, namespace_id: name.toLowerCase() })),
];
const predecessor = {
  resources: { bindings: [
    ...storage,
    { name: "TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST", type: "plain_text", text: "tester@example.invalid" },
    { name: "TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET", type: "secret_text" },
    { name: "TAKOSUMI_SHARED_AUTH_SESSION_SECRET", type: "secret_text" },
    { name: "HOSTED", type: "service", service: "old" },
  ], script_runtime: { containers: [{ class_name: "OpenTofuRunnerObject" }] } },
};
const candidate = {
  resources: { bindings: [
    ...storage,
    { name: "TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST", type: "plain_text", text: "tester@example.invalid" },
    { name: "TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET", type: "secret_text" },
    { name: "TAKOSUMI_SHARED_AUTH_SESSION_SECRET", type: "secret_text" },
    { name: "TAKOSUMI_CAPSULE_OWNER_SUBJECT", type: "service", service: "takosumi-auth-staging", environment: "production", entrypoint: "CapsuleOwnerSubject" },
  ], script_runtime: {} },
};

test("staging topology preserves real storage identities and its login allowlist", () => {
  expect(() => assertStageTopologyProtectedBindings(predecessor, candidate)).not.toThrow();
  const changed = structuredClone(candidate);
  changed.resources.bindings[0]!.id = "c".repeat(32);
  expect(() => assertStageTopologyProtectedBindings(predecessor, changed)).toThrow("platform_stage_topology_storage_identity_changed");
  const broadened = structuredClone(candidate);
  broadened.resources.bindings.find((entry) => entry.name === "TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST")!.text = "*";
  expect(() => assertStageTopologyProtectedBindings(predecessor, broadened)).toThrow("platform_stage_topology_allowlist_changed");
});

test("staging topology refuses stale billing, container and missing RP secret", () => {
  const stale = structuredClone(candidate);
  stale.resources.bindings.push({ name: "TAKOSUMI_BILLING", type: "service", service: "old" } as never);
  expect(() => assertStageTopologyProtectedBindings(predecessor, stale)).toThrow("platform_stage_topology_service_invalid");
  const container = structuredClone(candidate);
  container.resources.script_runtime.containers = [{ class_name: "OpenTofuRunnerObject" }] as never;
  expect(() => assertStageTopologyProtectedBindings(predecessor, container)).toThrow("platform_stage_topology_container_retained");
  const missing = structuredClone(candidate);
  missing.resources.bindings.splice(missing.resources.bindings.findIndex((entry) => entry.name === "TAKOSUMI_SHARED_AUTH_SESSION_SECRET"), 1);
  expect(() => assertStageTopologyProtectedBindings(predecessor, missing)).toThrow("platform_stage_topology_secret_set_changed");
});

test("target requires external issuer, no Container, one owner service and no run-count throttle", () => {
  const config = `name = "takosumi-staging"\nworkers_dev = false\npreview_urls = false\n` +
    `[[d1_databases]]\nbinding = "TAKOSUMI_ACCOUNTS_DB"\n[[d1_databases]]\nbinding = "TAKOSUMI_CONTROL_DB"\n` +
    ["R2_ARTIFACTS", "R2_SOURCE", "R2_STATE", "R2_BACKUPS"].map((name) => `[[r2_buckets]]\nbinding = "${name}"\n`).join("") +
    `[[services]]\nbinding = "TAKOSUMI_CAPSULE_OWNER_SUBJECT"\nservice = "takosumi-auth-staging"\nentrypoint = "CapsuleOwnerSubject"\n` +
    ["COORDINATION", "RUN_OWNER", "RUNNER"].map((name) => `[[durable_objects.bindings]]\nname = "${name}"\n`).join("") +
    `[vars]\nTAKOSUMI_ENVIRONMENT = "staging"\nTAKOSUMI_SHARED_AUTH_ISSUER = "https://auth-staging.takos.jp"\n` +
    `TAKOSUMI_SHARED_AUTH_CLIENT_ID = "stage-client"\nTAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST = "tester@example.invalid"\nTAKOSUMI_PLATFORM_EXTENSIONS = "[]"\n`;
  expect(() => assertStageTopologyTarget(config)).not.toThrow();
  expect(() => assertStageTopologyTarget(config + `TAKOSUMI_RUN_QUOTA_MAX_PER_DAY = "60"\n`)).toThrow("platform_stage_topology_target_invalid");
  expect(() => assertStageTopologyTarget(config + `[[containers]]\nclass_name = "OpenTofuRunnerObject"\n`)).toThrow("platform_stage_topology_target_invalid");
});

test("staging upload compares executable bytes while isolating local Wrangler diagnostics", () => {
  const seal = (code: string, diagnostic: string) => ({
    digest: diagnostic,
    entries: [
      { path: "README.md", sha256: diagnostic, size: 23 },
      { path: "entry-worker.js", sha256: code, size: 8 },
      { path: "entry-worker.js.map", sha256: diagnostic, size: 58 },
      { path: "extra.wasm", sha256: "module", size: 5 },
    ],
  });
  const left = seal("entry", "first");
  const right = seal("entry", "second");
  expect(samePlatformWorkerUpload(left, right, "")).toBe(true);
  expect(samePlatformWorkerUpload(left, right, "upload_source_maps = true")).toBe(false);
  expect(samePlatformWorkerUpload(left, seal("change", "first"), "")).toBe(false);
  right.entries[3]!.sha256 = "drift";
  expect(samePlatformWorkerUpload(left, right, "")).toBe(false);
  right.entries.pop();
  expect(samePlatformWorkerUpload(left, right, "")).toBe(false);
});

test("topology recovery requires a paired candidate and tag distinct from the predecessor", async () => {
  const prior = "11111111-1111-1111-1111-111111111111";
  const next = "22222222-2222-2222-2222-222222222222";
  const tag = "tks-stg-topology-" + "a".repeat(32);
  const plan = ["plan", "--config", "/invalid", "--predecessor", prior, "--issuer-version", next];
  for (const extra of [
    ["--resume-version", next], ["--resume-tag", tag],
    ["--resume-version", prior, "--resume-tag", tag],
    ["--resume-version", next, "--resume-tag", "wrong"],
  ]) {
    await expect(runPlatformStageTopologyRelease([...plan, ...extra])).rejects.toThrow("platform_stage_topology_arguments_invalid");
  }
});
