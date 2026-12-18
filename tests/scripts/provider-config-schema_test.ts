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
