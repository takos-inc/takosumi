import { describe, expect, test } from "bun:test";
import { lagging } from "../helpers/lagging_cloudflare.ts";
import * as provider from "../../scripts/lib/production-worker-provider.ts";
import {
  applyAuthProduction,
  AUTH_PRODUCTION_SECRETS,
  AuthProductionIncompleteError,
  type AuthProductionRuntime,
  closeAuthProduction,
  openAuthProduction,
  realizeAuthProductionConfig,
  rollbackAuthProduction,
  validateAuthProductionConfig,
} from "../../scripts/auth-production-release.ts";
import { PRODUCTION_CONTROL_SCHEMA_MAX } from "../../scripts/lib/production-worker-provider.ts";
import { buildControlD1SchemaPlan } from "../../deploy/platform/control_d1_schema.ts";
import { ACCOUNTS, CONTROL, FakeAuthCloudflare, type Json, NEW, OLD, validConfig } from "../helpers/fake_auth_cloudflare.ts";

describe("validateAuthProductionConfig", () => {
  test("accepts minimal-privilege declarative production config", () => {
    const result = validateAuthProductionConfig(validConfig());
    expect(result.worker).toBe("takosumi-auth");
    expect(result.issuer).toBe("https://auth.takos.jp");
    expect(result.d1Bindings).toEqual(["TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB"]);
  });

  test("rejects forbidden bindings, account_id, main path, email, local paths, and preview URLs", () => {
    expect(() => validateAuthProductionConfig(`account_id = "abc"\n${validConfig()}`)).toThrow("account_id");
    expect(() => validateAuthProductionConfig(`main = "src/index.ts"\n${validConfig()}`)).toThrow("main_path");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n# ops@example.com\n`)).toThrow("email");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n# /home/dev/file\n`)).toThrow("local_path");
    expect(() => validateAuthProductionConfig(validConfig().replace("workers_dev = false", "workers_dev = true"))).toThrow("preview_urls");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[r2_buckets]]\nbinding = "R2_STATE"\nbucket_name = "x"\n`)).toThrow("r2_buckets");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[durable_objects.bindings]]\nname = "RUNNER"\nclass_name = "OpenTofuRunnerObject"\n`)).toThrow("durable_objects");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[containers]]\nclass_name = "X"\n`)).toThrow("containers");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[services]]\nbinding = "HOSTED"\nservice = "takosumi-hosted"\n`)).toThrow("services");
    expect(() => validateAuthProductionConfig(`${validConfig()}\nTAKOSUMI_FAKE_SECRET = "nope"\n`)).toThrow("secret_var");
  });
});

const apply = async (cloud: FakeAuthCloudflare) => {
  const plan = await applyAuthProduction(validConfig(), OLD, undefined, cloud.runtime);
  return applyAuthProduction(validConfig(), OLD, String(plan.confirmation), cloud.runtime);
};
const open = (cloud: FakeAuthCloudflare, version = NEW) =>
  openAuthProduction(version, `takosumi-auth:open:${version}`, cloud.runtime);
const close = (cloud: FakeAuthCloudflare) => closeAuthProduction("takosumi-auth:close", cloud.runtime);
const owner = (cloud: FakeAuthCloudflare) => cloud.owner();

describe("takosumi-auth production release", () => {
  test("records this source's newest Control schema", async () => {
    expect((await buildControlD1SchemaPlan()).migrations.at(-1)!.version).toBe(PRODUCTION_CONTROL_SCHEMA_MAX);
  });

  test("a plan writes nothing and an apply leaves the route in maintenance", async () => {
    const cloud = new FakeAuthCloudflare();
    const plan = await applyAuthProduction(validConfig(), OLD, undefined, cloud.runtime);
    expect(cloud.writes).toEqual([]);
    expect(plan).toMatchObject({ mutation: false, route: "closed", controlSchemaHead: 79, inheritedSecrets: [...AUTH_PRODUCTION_SECRETS] });
    expect(plan.changedVariables).toEqual(["TAKOSUMI_AUTH_ARTIFACT_DIGEST", "TAKOSUMI_AUTH_CONTROL_SCHEMA_MAX", "TAKOSUMI_AUTH_SOURCE_COMMIT"]);
    expect(await applyAuthProduction(validConfig(), OLD, String(plan.confirmation), cloud.runtime)).toMatchObject({ version: NEW, mutation: true });
    expect(cloud.writes).toEqual(["POST /workers/workers/takosumi-auth/versions", "POST /workers/scripts/takosumi-auth/deployments"]);
    expect(owner(cloud)).toBe("takos-maintenance");
    expect(cloud.crons).toEqual([]);
    expect(JSON.stringify(cloud.versions.get(NEW))).not.toContain("replace-with-");
  });

  test("an apply refuses before any write", async () => {
    const cases: [string, (cloud: FakeAuthCloudflare) => void, string][] = [
      ["another predecessor", (cloud) => { cloud.deployments.unshift(NEW); }, "predecessor_not_serving"],
      ["a dirty checkout", (cloud) => { cloud.source.clean = false; }, "source_not_clean"],
      ["an unmerged commit", (cloud) => { cloud.source.merged = false; }, "source_not_on_main"],
      ["CI", (cloud) => { cloud.ci = true; }, "ci_refused"],
      ["a missing secret", (cloud) => { cloud.versions.get(OLD)!.resources.bindings.splice(-2, 1); }, "secret_set_changed"],
      ["a served variable the config lost", (cloud) => { cloud.versions.get(OLD)!.resources.bindings.push({ name: "TAKOSUMI_EXTRA", type: "plain_text", text: "x" }); }, "served_variable_missing:TAKOSUMI_EXTRA"],
      ["a hostname owned by another Worker", (cloud) => { cloud.domains[0]!.service = "other"; }, "hostname_owned_by_another_worker"],
      ["a partly opened route", (cloud) => { cloud.crons = ["*/1 * * * *"]; }, "route_partly_open"],
    ];
    for (const [, change, code] of cases) {
      const cloud = new FakeAuthCloudflare();
      change(cloud);
      await expect(applyAuthProduction(validConfig(), OLD, "sha256:any", cloud.runtime)).rejects.toThrow(code);
      expect(cloud.writes).toEqual([]);
    }
    const cloud = new FakeAuthCloudflare();
    await expect(applyAuthProduction(validConfig(), OLD, "sha256:any", cloud.runtime)).rejects.toThrow("confirmation_mismatch");
    expect(cloud.writes).toEqual([]);
  });

  test("the config may not move the databases or the Google client", () => {
    const served = { databases: { TAKOSUMI_ACCOUNTS_DB: ACCOUNTS, TAKOSUMI_CONTROL_DB: CONTROL },
      vars: { TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: '[{"providerId":"google","clientId":"google-client"}]' } };
    expect(realizeAuthProductionConfig(validConfig(), served).databases).toEqual(served.databases);
    expect(() => realizeAuthProductionConfig(validConfig().replace("replace-with-control-d1-id", ACCOUNTS), served)).toThrow("database_identity_changed");
    expect(() => realizeAuthProductionConfig(validConfig().replace("replace-with-google-oauth-client-id", "another"), served)).toThrow("google_client_changed");
  });

  test("a deployment that appears during the upload is not replaced", async () => {
    const cloud = new FakeAuthCloudflare();
    cloud.before = (key) => { if (key.startsWith("POST /workers/workers/")) cloud.deployments.unshift(CONTROL); };
    const error = await apply(cloud).catch((caught) => caught);
    expect(error).toBeInstanceOf(AuthProductionIncompleteError);
    expect(error.recovery).toMatchObject({ uploadedVersion: NEW, reason: "auth_production_concurrent_deployment" });
    expect(cloud.writes).toHaveLength(1);
  });

  test("open moves only the auth hostname, starts the cron first and reads the public issuer", async () => {
    const cloud = new FakeAuthCloudflare();
    await expect(open(cloud, OLD)).rejects.toThrow("version_not_from_this_release");
    expect(cloud.writes).toEqual([]);
    await apply(cloud);
    cloud.calls.length = 0;
    expect(await openAuthProduction(NEW, undefined, cloud.runtime)).toMatchObject({ mutation: false, route: "closed" });
    expect(cloud.writes).toEqual([]);
    expect(await open(cloud)).toMatchObject({ route: "open", mutation: true });
    expect(cloud.writes).toEqual([
      "PUT /workers/scripts/takosumi-auth/schedules",
      "POST /workers/scripts/takosumi-auth/domains/changeset?replace_state=true",
      "PUT /workers/scripts/takosumi-auth/domains/records",
    ]);
    expect(cloud.domains.map((entry) => entry.service)).toEqual(["takosumi-auth", "takos-maintenance", "takos-maintenance"]);
  });

  test("a failed public readback is reported, and close returns the hostname while keeping the others", async () => {
    const cloud = new FakeAuthCloudflare();
    await apply(cloud);
    cloud.publicStatus = 503;
    const error = await open(cloud).catch((caught) => caught);
    expect(error.recovery).toMatchObject({ action: "open", reason: "auth_production_public_readback_failed:/healthz" });
    expect(await close(cloud)).toMatchObject({ route: "closed", mutation: true });
    expect(cloud.domains.map((entry) => entry.service)).toEqual(Array(3).fill("takos-maintenance"));
    expect(cloud.crons).toEqual([]);
  });

  test("a changeset with any other effect stops before the hostname moves", async () => {
    const cloud = new FakeAuthCloudflare();
    await apply(cloud);
    const runtime = cloud.runtime;
    const wrapped: AuthProductionRuntime = { ...runtime, request: async (method, path, body) => {
      const value = await runtime.request(method, path, body);
      return path.includes("changeset") ? { ...(value as Json), removed: [{ hostname: "app.takosumi.com" }] } : value;
    } };
    await expect(openAuthProduction(NEW, `takosumi-auth:open:${NEW}`, wrapped)).rejects.toBeInstanceOf(AuthProductionIncompleteError);
    expect(owner(cloud)).toBe("takos-maintenance");
  });

  test("close moves the hostname first, whatever else is unexpected", async () => {
    const changes: ((cloud: FakeAuthCloudflare) => void)[] = [
      (cloud) => { cloud.crons = ["0 0 * * *"]; },
      (cloud) => { cloud.subdomain.enabled = true; },
      (cloud) => { cloud.domains.push({ ...cloud.domains[0]!, hostname: "extra.example.test", service: "takosumi-auth" }); },
      (cloud) => { cloud.unchangedRow = {}; },
    ];
    for (const change of changes) {
      const cloud = new FakeAuthCloudflare();
      await apply(cloud);
      await open(cloud);
      change(cloud);
      cloud.calls.length = 0;
      expect(await close(cloud)).toMatchObject({ route: "closed", hostname: "takos-maintenance" });
      expect(cloud.owner()).toBe("takos-maintenance");
      expect(cloud.crons).toEqual([]);
      expect(cloud.writes.at(-1)).toBe("PUT /workers/scripts/takosumi-auth/schedules");
      expect(new Set(cloud.calls.filter((call) => call.startsWith("GET ")))).toEqual(
        new Set(["GET /workers/domains", "GET /workers/scripts/takosumi-auth/schedules"]));
    }
  });

  test("a close whose cron cannot be read has still moved the hostname", async () => {
    const cloud = new FakeAuthCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.before = (key) => { if (key.endsWith("/schedules")) throw new Error("socket closed"); };
    expect((await close(cloud).catch((caught) => caught)).recovery).toMatchObject({
      action: "close", hostname: "takos-maintenance", servingVersion: NEW });
    expect(cloud.owner()).toBe("takos-maintenance");
  });

  test("late reads are repeated and no write is", async () => {
    const cloud = new FakeAuthCloudflare();
    const plan = await applyAuthProduction(validConfig(), OLD, undefined, cloud.runtime);
    let missing = 2;
    cloud.before = (key) => {
      if (key === `GET /workers/scripts/takosumi-auth/versions/${NEW}` && missing-- > 0) throw new Error("auth_production_provider_get_failed:404");
    };
    const runtime = lagging(cloud.runtime);
    expect(await applyAuthProduction(validConfig(), OLD, String(plan.confirmation), runtime)).toMatchObject({ version: NEW });
    expect(cloud.writes).toHaveLength(2);
    expect(await openAuthProduction(NEW, `takosumi-auth:open:${NEW}`, runtime)).toMatchObject({
      route: "open", crons: { configured: ["*/1 * * * *"], observed: "not_checked" } });
    expect(await closeAuthProduction("takosumi-auth:close", runtime)).toMatchObject({
      route: "closed", crons: { configured: [], observed: "not_checked" } });
    expect(cloud.writes).toHaveLength(8);
  });

  test("a rollback refused because of changed secrets is forced only with their exact names", async () => {
    const cloud = new FakeAuthCloudflare();
    await apply(cloud);
    cloud.before = (key) => {
      if (key === "POST /workers/scripts/takosumi-auth/deployments") throw new provider.ProductionSecretsChangedError(["SECRET_A"]);
    };
    const plan = await rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime);
    const rollback = (confirm?: string) => rollbackAuthProduction(OLD, NEW, String(plan.confirmation), cloud.runtime, confirm);
    const confirmation = `takosumi-auth:force-secrets:rollback:${OLD}:SECRET_A`;
    for (const confirm of [undefined, `takosumi-auth:force-secrets:rollback:${NEW}:SECRET_A`, `${confirmation},SECRET_B`]) {
      expect((await rollback(confirm).catch((caught) => caught)).recovery).toMatchObject({
        reason: "auth_production_secrets_changed", servingVersion: NEW, changedSecrets: ["SECRET_A"], secretConfirmation: confirmation });
    }
    expect(cloud.writes.filter((call) => call.includes("force"))).toEqual([]);
    expect(await rollback(confirmation)).toMatchObject({ mutation: true });
    expect(cloud.deployments[0]).toBe(OLD);
  });

  test("rollback needs a closed route and a Version that can read the current schema", async () => {
    const cloud = new FakeAuthCloudflare();
    await apply(cloud);
    await open(cloud);
    await expect(rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime)).rejects.toThrow("route_must_be_closed");
    await close(cloud);
    cloud.head = 85;
    await expect(rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime)).rejects.toThrow("rollback_schema_unreadable:v85");
    cloud.head = 79;
    const plan = await rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime);
    expect(await rollbackAuthProduction(OLD, NEW, String(plan.confirmation), cloud.runtime)).toMatchObject({ mutation: true });
    expect(cloud.deployments[0]).toBe(OLD);
    expect(owner(cloud)).toBe("takos-maintenance");
  });
});
