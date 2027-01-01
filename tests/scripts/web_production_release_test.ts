import { describe, expect, test } from "bun:test";
import { lagging } from "../helpers/lagging_cloudflare.ts";
import * as release from "../../scripts/web-production-release.ts";
import * as provider from "../../scripts/lib/production-worker-provider.ts";
import {
  applyWebProduction,
  closeWebProduction,
  openWebProduction,
  rollbackWebProduction,
  WEB_PRODUCTION_SECRETS,
  WebProductionIncompleteError,
} from "../../scripts/web-production-release.ts";
import { PRODUCTION_CONTROL_SCHEMA_MAX } from "../../scripts/lib/production-worker-provider.ts";
import {
  COMPUTE, CONFIG, CONTROL, CONTROL_DB, CRON, FakeWebCloudflare, HOST, IMAGE, AUTH, type Json, LEGACY_SECRET, NEW, NEXT, OLD,
} from "../helpers/fake_web_cloudflare.ts";

const plan = (cloud: FakeWebCloudflare, config = CONFIG, predecessor = OLD) =>
  applyWebProduction(config, predecessor, undefined, cloud.runtime);
const apply = async (cloud: FakeWebCloudflare, config = CONFIG, predecessor = OLD) =>
  applyWebProduction(config, predecessor, String((await plan(cloud, config, predecessor)).confirmation), cloud.runtime);
const open = (cloud: FakeWebCloudflare, version = NEW) =>
  openWebProduction(version, `takosumi-platform:open:${version}`, cloud.runtime);
const close = (cloud: FakeWebCloudflare) => closeWebProduction("takosumi-platform:close", cloud.runtime);
const caught = async (work: Promise<unknown>): Promise<WebProductionIncompleteError> => {
  const error = await work.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(WebProductionIncompleteError);
  return error as WebProductionIncompleteError;
};

describe("takosumi-platform production apply", () => {
  test("the plan writes nothing and names every added, changed and removed binding", async () => {
    const cloud = new FakeWebCloudflare();
    const result = await plan(cloud);
    expect(cloud.writes).toEqual([]);
    expect(cloud.disposed).toBe(1);
    expect(result).toMatchObject({
      mutation: false, route: "closed", controlSchemaHead: PRODUCTION_CONTROL_SCHEMA_MAX, openCheck: "ready",
      addedBindings: ["TAKOSUMI_EXECUTION_HOST", "TAKOSUMI_FEDERATED_ASSERTION_ISSUER", "TAKOSUMI_WEB_ARTIFACT_DIGEST",
        "TAKOSUMI_WEB_BILLING", "TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN", "TAKOSUMI_WEB_CONTROL_SCHEMA_MAX", "TAKOSUMI_WEB_SOURCE_COMMIT"],
      changedBindings: ["TAKOSUMI_TAKOFORM_RUNNER_IMAGE"],
      removedBindings: ["TAKOSUMI_ALLOWED_PROVIDERS"],
      keptSecrets: [...WEB_PRODUCTION_SECRETS, LEGACY_SECRET].sort(),
    });
  });

  test("an apply uploads and activates once and never touches the domain, cron or workers.dev", async () => {
    const cloud = new FakeWebCloudflare();
    expect(await apply(cloud)).toMatchObject({ version: NEW, mutation: true, route: "closed" });
    expect(cloud.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments"]);
    expect(cloud.owner()).toBe("takos-maintenance");
    expect(cloud.crons).toEqual([]);
    expect(cloud.deployed.takosumi![0]).toBe(NEW);
  });

  test("an apply refuses before any write", async () => {
    const served = (cloud: FakeWebCloudflare): Json[] => cloud.versions.get(OLD)!.resources.bindings;
    const drop = (cloud: FakeWebCloudflare, name: string) => {
      const list = served(cloud);
      list.splice(list.findIndex((entry) => entry.name === name), 1);
    };
    const cases: [string, (cloud: FakeWebCloudflare) => string | void, string][] = [
      ["another predecessor", (cloud) => { cloud.deployed.takosumi!.unshift(NEXT); }, "predecessor_not_serving"],
      ["a dirty checkout", (cloud) => { cloud.source.clean = false; }, "source_not_clean"],
      ["an unmerged commit", (cloud) => { cloud.source.merged = false; }, "source_not_on_main"],
      ["CI", (cloud) => { cloud.ci = true; }, "ci_refused"],
      ["a missing secret", (cloud) => drop(cloud, "TAKOSUMI_SECRET_STORE_PASSPHRASE"), "secret_missing:TAKOSUMI_SECRET_STORE_PASSPHRASE"],
      ["a variable that replaces a secret", () => CONFIG.replace("[vars]\n", `[vars]\n${LEGACY_SECRET} = "x"\n`), `secret_replaced:${LEGACY_SECRET}`],
      ["a lost bucket", (cloud) => { served(cloud).push({ name: "R2_EXTRA", type: "r2_bucket", bucket_name: "x" }); }, "stateful_binding_changed:R2_EXTRA"],
      ["another database", () => CONFIG.replace(CONTROL_DB, NEXT), "stateful_binding_changed:TAKOSUMI_CONTROL_DB"],
      ["a new Durable Object migration", () => CONFIG.replace("[triggers]", '[[migrations]]\ntag = "v10"\nnew_sqlite_classes = ["X"]\n\n[triggers]'), "durable_object_migration_required"],
      ["another cron", () => CONFIG.replace(CRON, "* * * * *"), "config_invalid"],
      ["another hostname", () => CONFIG.replace(`pattern = "${HOST}"`, 'pattern = "takosumi.com"'), "config_invalid"],
      ["a Container section", () => `${CONFIG}\n[[containers]]\nclass_name = "OpenTofuRunnerObject"\n`, "config_invalid"],
      ["a config without the execution host", () => CONFIG.replace(/\[\[services\]\]\nbinding = "TAKOSUMI_EXECUTION_HOST"\n.*\n.*\n/u, ""), "config_invalid"],
      ["a schema newer than this source", (cloud) => { cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX + 1; }, "control_schema_unsupported"],
      ["a hostname owned by another Worker", (cloud) => { cloud.domains[0]!.service = "other"; }, "hostname_owned_by_another_worker"],
      ["workers.dev on", (cloud) => { cloud.subdomain.enabled = true; }, "unexpected_public_path"],
      ["preview URLs on", (cloud) => { cloud.subdomain.previews_enabled = true; }, "unexpected_public_path"],
      ["a partly opened route", (cloud) => { cloud.crons = [CRON]; }, "route_partly_open"],
      ["an unserved secret upload", (cloud) => { cloud.history.unshift({ id: NEXT, number: 2, annotations: { "workers/triggered_by": "secret" } }); }, "unserved_upload"],
    ];
    for (const [name, change, code] of cases) {
      const cloud = new FakeWebCloudflare();
      const config = change(cloud) ?? CONFIG;
      await expect(applyWebProduction(config, OLD, "sha256:any", cloud.runtime), name).rejects.toThrow(code);
      expect(cloud.writes, name).toEqual([]);
    }
    const cloud = new FakeWebCloudflare();
    await expect(applyWebProduction(CONFIG, OLD, "sha256:any", cloud.runtime)).rejects.toThrow("confirmation_mismatch");
    expect(cloud.writes).toEqual([]);
  });

  test("an uploaded Version that lost a secret or binding is not activated", async () => {
    for (const name of [LEGACY_SECRET, "TAKOSUMI_EXECUTION_HOST", "RUN_OWNER"]) {
      const cloud = new FakeWebCloudflare();
      cloud.alterUpload = (bindings) => bindings.filter((entry) => entry.name !== name);
      const error = await caught(apply(cloud));
      expect(error.recovery).toMatchObject({ uploadedVersion: NEW, servingVersion: OLD,
        reason: expect.stringContaining("web_production_uploaded_version_mismatch:") });
      expect(cloud.writes).toEqual(["UPLOAD"]);
    }
    const cloud = new FakeWebCloudflare();
    cloud.alterUpload = (bindings) => bindings.map((entry) => entry.name === "RUN_OWNER" ? { ...entry, namespace_id: "e".repeat(32) } : entry);
    expect((await caught(apply(cloud))).recovery.reason).toBe("web_production_uploaded_version_mismatch:identity");
  });

  test("a change to a Worker the Web depends on or a concurrent deployment stops the activation", async () => {
    for (const id of ["takoserver-control", "takoserver-compute", "takosumi-auth", "takos-maintenance"]) {
      const other = new FakeWebCloudflare();
      other.before = (key) => {
        if (key === "UPLOAD") other.scripts = [...other.scripts.filter((entry) => entry.id !== id), { id, etag: "changed" }];
      };
      expect((await caught(apply(other))).recovery.reason).toBe(`web_production_dependency_workers_changed:${id}`);
      expect(other.writes).toEqual(["UPLOAD"]);
    }
    const concurrent = new FakeWebCloudflare();
    concurrent.before = (key) => { if (key === "UPLOAD") concurrent.deployed.takosumi!.unshift(NEXT); };
    expect((await caught(apply(concurrent))).recovery).toMatchObject({ servingVersion: NEXT, reason: "web_production_concurrent_deployment" });
    expect(concurrent.writes).toEqual(["UPLOAD"]);
  });

  test("a change to an unrelated Worker or hostname is information and never makes the release incomplete", async () => {
    for (const step of ["UPLOAD", "POST /workers/scripts/takosumi/deployments"]) {
      const cloud = new FakeWebCloudflare();
      cloud.before = (key) => {
        if (key !== step) return;
        cloud.scripts[1]!.etag = "changed";
        cloud.domains.push({ hostname: "new.example.test", zone_id: "f".repeat(32), service: "other" });
        cloud.zoneRoutes.push({ pattern: "docs.takosumi.com/*", script: "other" });
      };
      expect(await apply(cloud)).toMatchObject({ version: NEW, mutation: true, unrelatedWorkerChanges: ["takosumi-staging"] });
    }
  });

  test("a new zone route that covers the Web hostname stops the activation", async () => {
    for (const pattern of ["*.takosumi.com/*", "*takosumi.com/*", "https://app.takosumi.com/api/*"]) {
      const cloud = new FakeWebCloudflare();
      cloud.before = (key) => { if (key === "UPLOAD") cloud.zoneRoutes.push({ pattern, script: "other" }); };
      await caught(apply(cloud));
      expect(cloud.writes, pattern).toEqual(["UPLOAD"]);
    }
  });

  test("a failure after the activation says that the new Version serves", async () => {
    const cloud = new FakeWebCloudflare();
    cloud.before = (key) => { if (key.startsWith("POST ")) cloud.scripts[2]!.etag = "changed"; };
    expect((await caught(apply(cloud))).recovery).toMatchObject({ stage: "activated", servingVersion: NEW,
      reason: "web_production_dependency_workers_changed:takoserver-control" });
  });

  test("an upload that lost a secret blocks the next one until it is discarded", async () => {
    const cloud = new FakeWebCloudflare();
    cloud.alterUpload = (bindings) => bindings.filter((entry) => entry.name !== LEGACY_SECRET);
    await caught(apply(cloud));
    cloud.alterUpload = (bindings) => bindings;
    cloud.nextId = NEXT;
    cloud.calls.length = 0;
    await expect(plan(cloud)).rejects.toThrow(`newest_upload_secrets_differ:${NEW}:${LEGACY_SECRET}`);
    const discard = (version: string, confirm?: string) => release.discardWebProductionUpload(version, confirm, cloud.runtime);
    const confirmation = `takosumi-platform:discard-upload:${NEW}`;
    expect(await discard(NEW)).toMatchObject({ missingSecrets: [LEGACY_SECRET], serving: OLD, confirmation, mutation: false });
    await expect(discard(OLD)).rejects.toThrow("version_is_serving");
    await expect(discard(NEW, "yes")).rejects.toThrow("confirmation_mismatch");
    cloud.deployed.takosumi!.push(NEW);
    await expect(discard(NEW, confirmation)).rejects.toThrow("version_was_deployed");
    cloud.deployed.takosumi!.pop();
    expect(cloud.writes).toEqual([]);
    expect(await discard(NEW, confirmation)).toMatchObject({ newestUpload: OLD, mutation: true });
    expect(cloud.writes).toEqual([`DELETE /workers/workers/takosumi/versions/${NEW}`]);
    expect(await apply(cloud)).toMatchObject({ version: NEXT, mutation: true });
  });

  test("discard refuses an upload of another tool and one that keeps every secret", async () => {
    const cloud = new FakeWebCloudflare();
    cloud.before = (key) => { if (key.startsWith("POST ")) throw new Error("socket closed"); };
    await caught(apply(cloud));
    const discard = () => release.discardWebProductionUpload(NEW, `takosumi-platform:discard-upload:${NEW}`, cloud.runtime);
    await expect(discard()).rejects.toThrow("upload_keeps_secrets");
    cloud.history[0]!.annotations = { "workers/triggered_by": "version_upload" };
    await expect(discard()).rejects.toThrow("unserved_upload");
    expect(cloud.writes.filter((call) => call.startsWith("DELETE"))).toEqual([]);
  });

  test("an unknown upload or activation outcome is reported and never repeated", async () => {
    const upload = new FakeWebCloudflare();
    upload.before = (key) => { if (key === "UPLOAD") throw new Error("socket closed"); };
    expect((await caught(apply(upload))).recovery).toMatchObject({ stage: "upload", uploadedVersion: "unknown", servingVersion: OLD });
    expect(upload.writes).toEqual(["UPLOAD"]);
    const activate = new FakeWebCloudflare();
    activate.before = (key) => { if (key.startsWith("POST ")) throw new Error("socket closed"); };
    expect((await caught(apply(activate))).recovery).toMatchObject({ stage: "activate", uploadedVersion: NEW, servingVersion: OLD });
    expect(activate.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments"]);
    // This command's own unserved upload does not block the next reviewed attempt.
    activate.before = () => {};
    activate.nextId = NEXT;
    expect(await apply(activate)).toMatchObject({ version: NEXT, mutation: true });
  });

  test("an update of an open Web also needs its dependencies and is read back publicly", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.nextId = NEXT;
    cloud.set(COMPUTE, "COMPUTE_IMAGE_DIGEST", { text: `sha256:${"9".repeat(64)}` });
    await expect(plan(cloud, CONFIG, NEW)).rejects.toThrow("runner_image_mismatch");
    cloud.set(COMPUTE, "COMPUTE_IMAGE_DIGEST", { text: IMAGE });
    cloud.calls.length = 0;
    expect(await apply(cloud, CONFIG, NEW)).toMatchObject({ version: NEXT, route: "open" });
    expect(cloud.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments"]);
    expect(cloud.owner()).toBe("takosumi");
  });
});

describe("takosumi-platform production open and close", () => {
  test("late hostname and cron reads are repeated and no write is", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    cloud.calls.length = 0;
    expect(await openWebProduction(NEW, `takosumi-platform:open:${NEW}`, lagging(cloud.runtime))).toMatchObject({
      route: "open", crons: { configured: [CRON], observed: "not_checked" } });
    expect(cloud.writes).toHaveLength(3);
    cloud.calls.length = 0;
    expect(await closeWebProduction("takosumi-platform:close", lagging(cloud.runtime))).toMatchObject({
      route: "closed", hostname: "takos-maintenance", crons: { configured: [], observed: "not_checked" } });
    expect(cloud.writes).toHaveLength(3);
  });

  test("close works when the changeset does not mark unchanged hostnames", async () => {
    const cloud = new FakeWebCloudflare();
    cloud.unchangedRow = {};
    await apply(cloud);
    await open(cloud);
    expect(await close(cloud)).toMatchObject({ route: "closed" });
    expect(cloud.owner()).toBe("takos-maintenance");
  });

  test("open starts the cron, moves only the Web hostname and reads it back", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    cloud.calls.length = 0;
    expect(await openWebProduction(NEW, undefined, cloud.runtime)).toMatchObject({
      mutation: false, route: "closed", confirmation: `takosumi-platform:open:${NEW}` });
    expect(cloud.writes).toEqual([]);
    expect(await open(cloud)).toMatchObject({ route: "open", mutation: true });
    expect(cloud.writes).toEqual([
      "PUT /workers/scripts/takosumi/schedules",
      "POST /workers/scripts/takosumi/domains/changeset?replace_state=true",
      "PUT /workers/scripts/takosumi/domains/records",
    ]);
    expect(cloud.crons).toEqual([CRON]);
    expect(cloud.domains.map((entry) => entry.service)).toEqual(["takosumi", "takos-maintenance", "takos-maintenance"]);
  });

  test("open refuses a Version, schema, entrypoint or runner mismatch before any write", async () => {
    const named = (cloud: FakeWebCloudflare, id: string, name: string) => {
      const list: Json[] = cloud.versions.get(id)!.resources.script.named_handlers;
      list.splice(list.findIndex((entry) => entry.name === name), 1);
    };
    const cases: [(cloud: FakeWebCloudflare) => void, string][] = [
      [(cloud) => { cloud.deployed.takosumi!.unshift(OLD); }, "version_not_serving"],
      [(cloud) => { cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX - 1; }, `control_schema_mismatch:v${PRODUCTION_CONTROL_SCHEMA_MAX - 1}`],
      [(cloud) => named(cloud, CONTROL, "TakosumiExecutionHost"), "entrypoint_missing:TAKOSUMI_EXECUTION_HOST"],
      [(cloud) => named(cloud, CONTROL, "TakosumiWebBilling"), "entrypoint_missing:TAKOSUMI_WEB_BILLING"],
      [(cloud) => named(cloud, AUTH, "AccountsFederatedAssertion"), "entrypoint_missing:TAKOSUMI_FEDERATED_ASSERTION_ISSUER"],
      [(cloud) => named(cloud, AUTH, "CapsuleOwnerSubject"), "entrypoint_missing:TAKOSUMI_CAPSULE_OWNER_SUBJECT"],
      [(cloud) => cloud.set(CONTROL, "COMPUTE_RUNNER_DIGEST", { text: `sha256:${"9".repeat(64)}` }), "runner_image_mismatch"],
      [(cloud) => cloud.set(COMPUTE, "COMPUTE_IMAGE_DIGEST", { text: `sha256:${"9".repeat(64)}` }), "runner_image_mismatch"],
      [(cloud) => { delete cloud.deployed["takoserver-compute"]; }, "dependency_unreadable:takoserver-compute:"],
      [(cloud) => { cloud.zoneRoutes = [{ pattern: `${HOST}/*`, script: "other" }]; }, "unexpected_public_path"],
      [(cloud) => { cloud.ci = true; }, "ci_refused"],
    ];
    for (const [change, code] of cases) {
      const cloud = new FakeWebCloudflare();
      await apply(cloud);
      cloud.calls.length = 0;
      change(cloud);
      await expect(open(cloud), code).rejects.toThrow(code);
      expect(cloud.writes, code).toEqual([]);
    }
    const cloud = new FakeWebCloudflare();
    await expect(open(cloud, OLD)).rejects.toThrow("version_not_from_this_release");
    expect(cloud.writes).toEqual([]);
  });

  test("a failed public readback is reported and close still returns the hostname", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    cloud.publicStatus = 500;
    expect((await caught(open(cloud))).recovery).toMatchObject({ action: "open", reason: "web_production_public_readback_failed:/" });
    cloud.publicStatus = 503;
    expect(await close(cloud)).toMatchObject({ route: "closed", mutation: true });
    expect(cloud.domains.map((entry) => entry.service)).toEqual(Array(3).fill("takos-maintenance"));
    expect(cloud.crons).toEqual([]);
  });

  test("close needs neither the source, the schema, the serving Version nor the dependencies", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.source.clean = false;
    cloud.source.merged = false;
    cloud.subdomain.enabled = true;
    cloud.deployed.takosumi = [];
    cloud.versions.clear();
    cloud.calls.length = 0;
    const refuse = async (): Promise<never> => { throw new Error("close must not need this"); };
    const runtime = { ...cloud.runtime, source: refuse, controlSchemaHead: refuse, package: refuse };
    expect(await closeWebProduction(undefined, runtime)).toMatchObject({ mutation: false, confirmation: "takosumi-platform:close" });
    expect(cloud.writes).toEqual([]);
    expect(await closeWebProduction("takosumi-platform:close", runtime)).toMatchObject({ route: "closed" });
    expect(cloud.owner()).toBe("takos-maintenance");
    expect(cloud.crons).toEqual([]);
    expect(new Set(cloud.calls.filter((call) => call.startsWith("GET ")))).toEqual(
      new Set(["GET /workers/domains", "GET /workers/scripts/takosumi/schedules"]));
  });

  test("close moves the hostname before the cron and reports a cron that would not stop", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.calls.length = 0;
    cloud.before = (key) => { if (key.endsWith("/schedules")) throw new Error("socket closed"); };
    expect((await caught(close(cloud))).recovery).toMatchObject({ action: "close", hostname: "takos-maintenance" });
    expect(cloud.owner()).toBe("takos-maintenance");
    cloud.before = () => {};
    expect(await close(cloud)).toMatchObject({ route: "closed" });
    expect(cloud.crons).toEqual([]);
  });
});

describe("a deployment refused because of changed secrets", () => {
  test("is forced only with the exact confirmation for the listed names", async () => {
    const cloud = new FakeWebCloudflare();
    let names = ["SECRET_A", "SECRET_B"];
    cloud.before = (key) => {
      if (key === "POST /workers/scripts/takosumi/deployments") throw new provider.ProductionSecretsChangedError(names);
    };
    const confirmation = `takosumi:force-secrets:apply:${OLD}:SECRET_A,SECRET_B`;
    expect((await caught(apply(cloud))).recovery).toMatchObject({ stage: "activate", servingVersion: OLD,
      reason: "web_production_secrets_changed", changedSecrets: names, secretConfirmation: confirmation });
    const again = async (confirm: string) => applyWebProduction(CONFIG, OLD, String((await plan(cloud)).confirmation), cloud.runtime, confirm);
    cloud.nextId = NEXT;
    names = ["SECRET_A", "SECRET_C"];
    await caught(again(confirmation));
    names = [];
    const unreadable = await caught(again(`takosumi:force-secrets:apply:${OLD}:`));
    expect(unreadable.recovery).not.toHaveProperty("secretConfirmation");
    expect(cloud.writes.filter((call) => call.includes("force"))).toEqual([]);
    names = ["SECRET_A", "SECRET_B"];
    cloud.calls.length = 0;
    expect(await again(confirmation)).toMatchObject({ version: NEXT, mutation: true });
    expect(cloud.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments",
      "POST /workers/scripts/takosumi/deployments?force=true"]);
  });
});

describe("takosumi-platform production rollback", () => {
  test("the Version before the launch cannot be restored", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    await expect(rollbackWebProduction(OLD, NEW, undefined, cloud.runtime)).rejects.toThrow("rollback_incompatible:close_and_repair_forward");
  });

  test("a compatible Version is restored only while the Web is closed", async () => {
    const cloud = new FakeWebCloudflare();
    await apply(cloud);
    cloud.nextId = NEXT;
    await apply(cloud, CONFIG, NEW);
    await open(cloud, NEXT);
    await expect(rollbackWebProduction(NEW, NEXT, undefined, cloud.runtime)).rejects.toThrow("route_must_be_closed");
    await close(cloud);
    cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX + 1;
    await expect(rollbackWebProduction(NEW, NEXT, undefined, cloud.runtime)).rejects.toThrow("rollback_incompatible:close_and_repair_forward");
    cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX;
    const result = await rollbackWebProduction(NEW, NEXT, undefined, cloud.runtime);
    cloud.calls.length = 0;
    expect(await rollbackWebProduction(NEW, NEXT, String(result.confirmation), cloud.runtime)).toMatchObject({ mutation: true });
    expect(cloud.writes).toEqual(["POST /workers/scripts/takosumi/deployments"]);
    expect(cloud.deployed.takosumi![0]).toBe(NEW);
  });
});
