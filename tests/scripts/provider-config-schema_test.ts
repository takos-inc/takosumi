import { collectMirrorSnapshot } from "../../scripts/lib/provider-config-mirror.ts";
import { expect, test } from "bun:test";
import { providerConfigPresentation, providerConfigSnapshot } from "../../scripts/lib/provider-config-schema.ts";
import { providerConfigValue, providerSetupOptionsFromCredentialRecipes } from "../../dashboard/src/views/account/lib/connections.ts";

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

const image = "sha256:" + "b".repeat(64);
const release = { ...raw, digest: "zh:" + "a".repeat(64), platform: "linux_amd64", selected: { [source]: version } };

test("offline collection returns reviewed scalar candidates and the exact package identity", async () => {
  const collected = await collectMirrorSnapshot(source, version, image, async (args) => {
    for (const flag of ["--pull=never", "--network=none", "--read-only", "--user=bun", "--cap-drop=ALL", "--rm"]) {
      expect(args).toContain(flag);
    }
    expect(args.slice(args.indexOf(image), args.indexOf(image) + 2)).toEqual([image, "-i"]);
    expect(args.slice(-2)).toEqual([source, version]);
    expect(args.some((value) => /^(-v|--volume|--mount|--env|--publish)/.test(value))).toBe(false);
    return JSON.stringify(release);
  });
  expect(collected).toEqual({ ...snapshot, package: { image, platform: release.platform, digest: release.digest } });
  expect(providerConfigPresentation(collected, selection, [source])).toEqual(providerConfigPresentation(snapshot, selection, [source]));
});

test("collection refuses invalid identifiers before Docker and mismatched provider selections after it", async () => {
  let invocations = 0;
  for (const [address, pin, id] of [
    ["team/cloud", version, image], ["terraform.io/builtin/terraform", version, image],
    ["private.example/../cloud", version, image], [source, ">= 1.0", image], [source, version, "latest"],
    [source, version + "\n", image],
  ]) {
    await expect(collectMirrorSnapshot(address, pin, id, async () => { invocations++; return ""; })).rejects.toThrow();
  }
  expect(invocations).toBe(0);
  for (const override of [
    { selected: { [source]: "2.1.1" } }, { selected: { "other.example/team/cloud": version } },
    { selected: { [source]: version, "other.example/team/cloud": version } }, { digest: "unverified" },
    { platform: "unknown" },
  ]) {
    await expect(collectMirrorSnapshot(source, version, image, async () => JSON.stringify({ ...release, ...override })))
      .rejects.toThrow("identity mismatch");
  }
  await expect(collectMirrorSnapshot(source, version, image, async () => "plugin-supplied message"))
    .rejects.toThrow("Invalid schema collection response");
});

test("committed offline mirror snapshots validate against recipe sources without exposing secret keys", async () => {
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
