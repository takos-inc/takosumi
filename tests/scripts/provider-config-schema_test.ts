import { expect, test } from "bun:test";
import { providerConfigPresentation, providerConfigSnapshot } from "../../scripts/lib/provider-config-schema.ts";
import { providerConfigValue, providerSetupOptionsFromCredentialRecipes } from "../../dashboard/src/views/account/lib/connections.ts";
import { resolve } from "node:path";

const source = "private.example/team/cloud";
const version = "2.1.0";
const optional = { type: "string", optional: true };
const raw = {
  format_version: "1.0",
  provider_schemas: {
    [source]: { provider: { version: 0, block: { attributes: {
      region: { ...optional, description: "untrusted text" },
      replicas: { type: "number", required: true },
      enabled: { type: "bool", optional: true },
      api_token: optional,
      private: { ...optional, sensitive: true },
      input: { ...optional, write_only: true },
      info: { ...optional, computed: true },
      invalid: { ...optional, sensitive: "false" },
      nested: { ...optional, type: ["list", "string"] },
      unrelated: optional,
    } } } },
  },
};
const selection = {
  source, version, snapshot: "demo.json", public_fields: ["region", "replicas", "enabled"],
  labels: { region: { ja: "地域" } }, require: ["region"],
};
const snapshot = providerConfigSnapshot(raw, source, version);

test("provider schema metadata is restricted to scalar inputs without descriptions or secret material", () => {
  expect(snapshot).toEqual({ source, version, fields: {
    region: { type: "string", required: false },
    replicas: { type: "number", required: true },
    enabled: { type: "bool", required: false },
    unrelated: { type: "string", required: false },
  } });
  expect(() => providerConfigSnapshot(raw, "other.example/team/cloud", version)).toThrow();
  expect(() => providerConfigSnapshot(raw, source, ">= 1.0")).toThrow();
  expect(() => providerConfigSnapshot({ ...raw, format_version: "2.0" }, source, version)).toThrow();
});

test("recipe approval must bind the snapshot, source, version and supported fields", () => {
  for (const patch of [
    { source: "other.example/team/cloud" }, { version: "2.1.1" },
    { public_fields: [] }, { public_fields: ["region", "region"] },
    { public_fields: ["region", "private"] }, { require: ["unrelated"] },
  ]) expect(() => providerConfigPresentation(snapshot, { ...selection, ...patch }, [source])).toThrow();
  expect(() => providerConfigPresentation(snapshot, selection, "*")).toThrow();
  expect(() => providerConfigPresentation(snapshot, selection, ["team/cloud"])).toThrow();
});

test("third-party config fields preserve scalar types and never convert the credential", () => {
  const [option] = providerSetupOptionsFromCredentialRecipes([{
    id: "team", displayName: "Team", terraformSource: [source], secretPartition: "test",
    authModes: { key: {
      env: { CLOUD_KEY: { from: "secret" } },
      presentation: { showInConnectionSetup: true, ...providerConfigPresentation(snapshot, selection, [source]) },
    } },
  }], "ja");
  expect(option!.fields.map((field) => [field.name, field.required, field.secret])).toEqual([
    ["CLOUD_KEY", true, true], ["region", true, false], ["replicas", true, false], ["enabled", false, false],
  ]);
  const [secret, region, replicas, enabled] = option!.fields;
  expect(region!.label).toBe("地域");
  expect(providerConfigValue(secret!, "001")).toBe("001");
  expect(providerConfigValue(enabled!, "false")).toBe(false);
  expect(providerConfigValue(enabled!, "yes")).toBeUndefined();
  expect(providerConfigValue(replicas!, "0")).toBe(0);
  for (const bad of ["0xff", "1e999", "Infinity", "9007199254740993", "NaN", ""]) {
    expect(providerConfigValue(replicas!, bad)).toBeUndefined();
  }
});

test("snapshot CLI accepts sanitized schema JSON and does not collect or execute a provider", async () => {
  const cwd = resolve(import.meta.dir, "../..");
  const child = Bun.spawn([process.execPath, "scripts/provider-config-snapshot.ts", source, version], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(JSON.stringify(raw));
  child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual(snapshot);
  expect(stdout).not.toContain("api_token");
  expect(stdout).not.toContain("untrusted text");

  const refused = Bun.spawn(
    [process.execPath, "scripts/provider-config-snapshot.ts", source, version, "--mirror-image", "sha256:" + "b".repeat(64)],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [refusedCode, refusedStdout, refusedStderr] = await Promise.all([
    refused.exited,
    new Response(refused.stdout).text(),
    new Response(refused.stderr).text(),
  ]);
  expect(refusedCode).not.toBe(0);
  expect(refusedStdout).toBe("");
  expect(refusedStderr).toContain("usage: bun scripts/provider-config-snapshot.ts SOURCE VERSION < schema.json");
});

test("committed provider schema snapshots validate against recipe sources without exposing secret keys", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const schemaDir = resolve(import.meta.dir, "../../recipes/provider-schemas");

  const cloudflare = JSON.parse(readFileSync(resolve(schemaDir, "cloudflare-5.19.1.json"), "utf8"));
  expect(Object.keys(cloudflare.fields).sort()).toEqual(["base_url", "email", "user_agent_operator_suffix"]);
  expect(
    providerConfigPresentation(
      cloudflare,
      {
        snapshot: "cloudflare-5.19.1.json",
        source: "registry.opentofu.org/cloudflare/cloudflare",
        version: "5.19.1",
        public_fields: ["base_url"],
        labels: { base_url: { en: "API base URL", ja: "API ベース URL" } },
      },
      ["cloudflare/cloudflare", "registry.opentofu.org/cloudflare/cloudflare"],
    ),
  ).toEqual({
    providerConfigFields: { base_url: { en: "API base URL", ja: "API ベース URL" } },
    providerConfigOptions: { base_url: { type: "string", required: false } },
  });
  expect(() =>
    providerConfigPresentation(
      cloudflare,
      {
        snapshot: "cloudflare-5.19.1.json",
        source: "registry.opentofu.org/cloudflare/cloudflare",
        version: "5.19.1",
        public_fields: ["api_token"],
      },
      ["registry.opentofu.org/cloudflare/cloudflare"],
    ),
  ).toThrow("Unsupported provider config field");

  for (const [file, sourceAddr] of [
    ["takoform-v1-1.0.1.json", "registry.opentofu.org/takos-inc/takoform"],
    ["edge-1.0.1.json", "registry.opentofu.org/takos-inc/edge"],
  ] as const) {
    const snap = JSON.parse(readFileSync(resolve(schemaDir, file), "utf8"));
    expect(Object.keys(snap.fields).sort()).toEqual([
      "allow_insecure_loopback",
      "endpoint",
      "host_api_root",
      "settlement_allowance_id",
    ]);
    expect(
      providerConfigPresentation(
        snap,
        {
          snapshot: file,
          source: sourceAddr,
          version: "1.0.1",
          public_fields: ["host_api_root"],
          labels: { host_api_root: { en: "Host API root URL", ja: "Host APIのルートURL" } },
        },
        [sourceAddr],
      ),
    ).toEqual({
      providerConfigFields: { host_api_root: { en: "Host API root URL", ja: "Host APIのルートURL" } },
      providerConfigOptions: { host_api_root: { type: "string", required: false } },
    });
  }
});
