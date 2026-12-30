import { expect, test } from "bun:test";
import {
  assertServingStateExportReviewClass,
  assertStateExportReviewConfigTransition,
  assertStateExportReviewVersionTransition,
  verifyStateExportReviewReadback,
} from "../../scripts/platform-state-export-review.ts";
import { runPlatformStateExportReviewRelease } from "../../scripts/platform-worker-release.ts";

test("staging State export discovery, anonymous rejection and serving version must agree", async () => {
  const version = "11111111-1111-4111-8111-111111111111";
  const origin = "https://app-staging.takosumi.com";
  const token = "takosumi.state-export.v1";
  const path = "/account/state-export";
  for (const enabled of [false, true]) {
    for (const changed of ["", "capability", "endpoint", "status", "cache", "version", "wrong-worker", "omitted", "invalid"]) {
      const shown = changed === "capability" ? !enabled : enabled;
      const status = changed === "status" ? 200 : enabled ? 403 : 404;
      const extensions = changed === "omitted" ? undefined : changed === "invalid" ? null :
        changed === "endpoint" ? { [token]: "https://other.invalid/" } :
        enabled ? { [token]: origin + path } : {};
      const calls: string[] = [];
      const result = verifyStateExportReviewReadback(version, enabled, {}, async (url, init) => {
        calls.push(url);
        expect(init.redirect).toBe("manual");
        const discovery = url === origin + "/.well-known/takosumi?include=capabilities";
        const headers = {
          "x-takosumi-version-id": changed === (discovery ? "version" : "wrong-worker") ? "unrelated" : version,
          "cache-control": changed === "cache" ? "public" : "private, no-store",
        };
        return discovery ? Response.json({ product: "takosumi", endpoints: { extensions },
          capabilities: { extensions: shown ? [token] : [] } }, { headers }) : new Response(null, { headers, status });
      });
      if (changed && (enabled || changed !== "omitted")) await expect(result).rejects.toThrow("public_readback_invalid");
      else {
        await result;
        expect(calls).toEqual([origin + "/.well-known/takosumi?include=capabilities",
          origin + path + "?workspaceId=readback&capsuleId=readback"]);
      }
    }
  }
});

const prior = `name = "takosumi-staging"
workers_dev = false
preview_urls = false
[[services]]
binding = "TAKOSUMI_CAPSULE_OWNER_SUBJECT"
service = "takosumi-auth-staging"
entrypoint = "CapsuleOwnerSubject"
[[services]]
binding = "TAKOSUMI_FEDERATED_ASSERTION_ISSUER"
service = "takosumi-auth-staging"
entrypoint = "AccountsFederatedAssertion"
[[durable_objects.bindings]]
name = "COORDINATION"
class_name = "CoordinationObject"
[[durable_objects.bindings]]
name = "RUN_OWNER"
class_name = "OpenTofuRunOwnerObject"
[[durable_objects.bindings]]
name = "RUNNER"
class_name = "OpenTofuRunnerObject"
${["ONE", "TWO", "THREE", "FOUR"].map((name, index) => `[[ratelimits]]
name = "${name}"
namespace_id = "${index + 1001}"
[ratelimits.simple]
limit = 10
period = 60
`).join("")}[[migrations]]
tag = "v9"
new_sqlite_classes = ["CoordinationObject"]
[vars]
TAKOSUMI_ENVIRONMENT = "staging"
TAKOSUMI_SHARED_AUTH_PROFILE = "shared-account"
TAKOSUMI_SHARED_AUTH_ORIGIN = "https://app-staging.takosumi.com"
TAKOSUMI_SHARED_AUTH_ISSUER = "https://auth-staging.takos.jp"
TAKOSUMI_ACCOUNTS_ISSUER = "https://auth-staging.takos.jp"
TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE = "predeployed"
TAKOSUMI_CONTROL_D1_SCHEMA_MODE = "predeployed"
TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST = "member@example.invalid"
`;

const next = prior.replace("[vars]", `[[ratelimits]]
name = "STATE_EXPORT_LIMITER"
namespace_id = "1005"
[ratelimits.simple]
limit = 10
period = 60
[[durable_objects.bindings]]
name = "STATE_EXPORT_REVIEWS"
class_name = "StateExportReviewObject"
[[migrations]]
tag = "v10"
new_sqlite_classes = ["StateExportReviewObject"]
[vars]`).replace("TAKOSUMI_ENVIRONMENT = \"staging\"", `TAKOSUMI_ENVIRONMENT = "staging"
TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED = "false"
TAKOSUMI_STATE_EXPORT_TARGET = "staging-export-1"`);

test("review registration changes only one dedicated namespace, limiter, target and append-only migration", () => {
  expect(() => assertStateExportReviewConfigTransition(next, prior)).not.toThrow();
  for (const candidate of [
    next.replace('namespace_id = "1005"', 'namespace_id = "1001"'),
    next.replace('name = "STATE_EXPORT_REVIEWS"', 'name = "RUNNER"'),
    next.replace('new_sqlite_classes = ["StateExportReviewObject"]', 'new_classes = ["StateExportReviewObject"]'),
    next.replace('tag = "v10"', 'tag = "v11"'),
    next.replace('TAKOSUMI_STATE_EXPORT_TARGET = "staging-export-1"', 'TAKOSUMI_STATE_EXPORT_TARGET = ""'),
    next.replace('limit = 10\nperiod = 60\n[[durable_objects.bindings]]\nname = "STATE_EXPORT_REVIEWS"',
      'limit = 100\nperiod = 60\n[[durable_objects.bindings]]\nname = "STATE_EXPORT_REVIEWS"'),
    next.replace('member@example.invalid', '*'),
    next.replace('TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED = "false"',
      'TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED = "true"'),
    next.replace('TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE = "predeployed"',
      'TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE = "bootstrap"'),
    next.replace('TAKOSUMI_CONTROL_D1_SCHEMA_MODE = "predeployed"',
      'TAKOSUMI_CONTROL_D1_SCHEMA_MODE = "bootstrap"'),
    next.replace('TAKOSUMI_ACCOUNTS_ISSUER = "https://auth-staging.takos.jp"',
      'TAKOSUMI_ACCOUNTS_ISSUER = "https://other.invalid"'),
    next.replace('workers_dev = false', 'workers_dev = true'),
    next.replace('service = "takosumi-auth-staging"', 'service = "other"'),
    next.replace('TAKOSUMI_ENVIRONMENT = "staging"', 'TAKOSUMI_ENVIRONMENT = "production"'),
    next.replace('[[services]]', '[[services]]\nbinding = "HOSTED"\nservice = "old"\n[[services]]'),
  ]) expect(() => assertStateExportReviewConfigTransition(candidate, prior)).toThrow();
  expect(() => assertStateExportReviewConfigTransition(next, next)).toThrow();
});

const registration = { action: "register", target: "staging-export-1", limiter: "1005" } as const;
const enabled = next.replace('TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED = "false"',
  'TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED = "true"');

test("registration must be closed and the same namespace is retained on enable and disable", () => {
  expect(assertStateExportReviewConfigTransition(next, prior)).toEqual(registration);
  expect(() => assertStateExportReviewConfigTransition(enabled, prior)).toThrow();
  expect(assertStateExportReviewConfigTransition(enabled, next)).toEqual({ ...registration, action: "enable" });
  expect(assertStateExportReviewConfigTransition(next, enabled)).toEqual({ ...registration, action: "disable" });
  for (const changed of [
    enabled.replace("staging-export-1", "different-target"), enabled.replace("member@example.invalid", "*"),
    enabled.replace('namespace_id = "1005"', 'namespace_id = "1009"'),
    enabled.replace('tag = "v10"', 'tag = "v11"'),
  ]) expect(() => assertStateExportReviewConfigTransition(changed, next)).toThrow();
});

const oldVersion = {
  resources: {
    script: { etag: "old", handlers: ["fetch"], named_handlers: [{ name: "StateExportReviewObject", handlers: ["class"] }], last_deployed_from: "wrangler" },
    bindings: [
      { name: "TAKOSUMI_CONTROL_DB", type: "d1", id: "a".repeat(32), database_id: "a".repeat(32) },
      { name: "R2_STATE", type: "r2_bucket", bucket_name: "state" },
      { name: "RUNNER", type: "durable_object_namespace", class_name: "OpenTofuRunnerObject", namespace_id: "b".repeat(32) },
      { name: "TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST", type: "plain_text", text: "member@example.invalid" },
      { name: "TAKOSUMI_SHARED_AUTH_SESSION_SECRET", type: "secret_text" },
    ],
    script_runtime: { migration_tag: "v9", containers: [], compatibility_date: "2026-04-01" },
  },
};
const newVersion = {
  resources: {
    bindings: [...oldVersion.resources.bindings,
      { name: "STATE_EXPORT_REVIEWS", type: "durable_object_namespace", class_name: "StateExportReviewObject", namespace_id: "c".repeat(32) },
      { name: "STATE_EXPORT_LIMITER", type: "ratelimit", namespace_id: "1005", simple: { limit: 10, period: 60 } },
      { name: "TAKOSUMI_STATE_EXPORT_TARGET", type: "plain_text", text: "staging-export-1" },
      { name: "TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED", type: "plain_text", text: "false" },
    ],
    script: { ...oldVersion.resources.script, etag: "new" },
    script_runtime: { ...oldVersion.resources.script_runtime, migration_tag: "v10" },
  },
};

test("provider readback preserves all old binding identities and the runtime", () => {
  expect(() => assertStateExportReviewVersionTransition(oldVersion, newVersion, registration)).not.toThrow();
  const changed = structuredClone(newVersion);
  changed.resources.bindings[0]!.id = "d".repeat(32);
  expect(() => assertStateExportReviewVersionTransition(oldVersion, changed, registration)).toThrow();
  const changedSecret = structuredClone(newVersion);
  changedSecret.resources.bindings.splice(4, 1);
  expect(() => assertStateExportReviewVersionTransition(oldVersion, changedSecret, registration)).toThrow();
  const reusedNamespace = structuredClone(newVersion);
  reusedNamespace.resources.bindings[5]!.namespace_id = "b".repeat(32);
  expect(() => assertStateExportReviewVersionTransition(oldVersion, reusedNamespace, registration)).toThrow();
  const changedRuntime = structuredClone(newVersion);
  changedRuntime.resources.script_runtime.compatibility_date = "2026-05-01";
  expect(() => assertStateExportReviewVersionTransition(oldVersion, changedRuntime, registration)).toThrow();
  const changedHandler = structuredClone(newVersion);
  changedHandler.resources.script.named_handlers = [];
  expect(() => assertStateExportReviewVersionTransition(oldVersion, changedHandler, registration)).toThrow();
  const sharedLimiter = structuredClone(newVersion);
  sharedLimiter.resources.bindings[6]!.namespace_id = "1001";
  oldVersion.resources.bindings.push({ name: "OLD_LIMITER", type: "ratelimit", namespace_id: "1001", simple: { limit: 5, period: 60 } });
  expect(() => assertStateExportReviewVersionTransition(oldVersion, sharedLimiter, registration)).toThrow();
  oldVersion.resources.bindings.pop();
});

test("planning requires the reviewed class in the already serving script", () => {
  expect(() => assertServingStateExportReviewClass(oldVersion.resources.script.named_handlers)).not.toThrow();
  expect(() => assertServingStateExportReviewClass([])).toThrow("platform_state_export_review_class_not_serving");
  expect(() => assertServingStateExportReviewClass([{ name: "StateExportReviewObject", handlers: ["fetch"] }]))
    .toThrow("platform_state_export_review_class_not_serving");
});

test("a changed or absent opt-in, or namespace drift on enabling, fails readback", () => {
  const missing = structuredClone(newVersion);
  missing.resources.bindings.pop();
  expect(() => assertStateExportReviewVersionTransition(oldVersion, missing, registration)).toThrow();
  const active = structuredClone(newVersion);
  active.resources.bindings.at(-1)!.text = "true";
  const enable = { ...registration, action: "enable" } as const;
  expect(() => assertStateExportReviewVersionTransition(oldVersion, active, registration)).toThrow();
  expect(() => assertStateExportReviewVersionTransition(newVersion, active, enable)).not.toThrow();
  expect(() => assertStateExportReviewVersionTransition(active, newVersion, { ...registration, action: "disable" })).not.toThrow();
  active.resources.bindings[5]!.namespace_id = "a".repeat(32);
  expect(() => assertStateExportReviewVersionTransition(newVersion, active, enable)).toThrow();
});

test("unreviewed apply is refused before reading any config or provider", async () => {
  await expect(runPlatformStateExportReviewRelease(["apply", "--config", "/private/next", "--previous-config", "/private/old",
    "--predecessor", "11111111-1111-1111-1111-111111111111"])).rejects.toThrow("platform_state_export_review_arguments_invalid");
});
