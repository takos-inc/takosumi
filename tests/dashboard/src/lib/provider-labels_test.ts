import { expect, test } from "bun:test";
import { installConnectionLabel, installDestinations } from "../../../../dashboard/src/lib/provider-labels.ts";

test("the same unnamed connection has a recognizable provider and suffix at review", () => {
  const provider = "cloudflare/cloudflare";
  const id = "conn_example_12345678";
  const row = { provider, connectionId: id, displayName: id };
  expect(installConnectionLabel(provider, id, id)).toBe("Cloudflare · …12345678");
  expect(installDestinations([row, row])).toEqual(["Cloudflare · …12345678"]);
  expect(installDestinations([row, { ...row, connectionId: "other", displayName: "Personal" }]))
    .toEqual(["Cloudflare · …12345678", "Personal"]);
});

test("review keeps separate accounts with identical names or suffixes distinguishable", () => {
  const rows = ["conn_A_12345678", "conn_B_12345678"].map((connectionId) => ({
    provider: "example/acme", connectionId, displayName: "Staging",
  }));
  expect(installDestinations(rows)).toEqual(["Staging (conn_A_12345678)", "Staging (conn_B_12345678)"]);
  expect(new Set(installDestinations(rows.map((row) => ({ ...row, displayName: row.connectionId })))).size).toBe(2);
});

test("the selection and review labels show only the supplied redacted Host origins", () => {
  const provider = "custom.example/acme/host";
  const old = { provider, connectionId: "old", displayName: "Takoserver Rehearsal",
    hostOrigin: "https://rehearsal.example.test" };
  const current = { provider, connectionId: "current", displayName: "Takoserver",
    hostOrigin: "https://api-staging.example.test" };
  expect(installDestinations([old, current])).toEqual([
    "Takoserver Rehearsal · https://rehearsal.example.test",
    "Takoserver · https://api-staging.example.test",
  ]);
  expect(installConnectionLabel(provider, current.connectionId, current.displayName, current.hostOrigin))
    .toBe("Takoserver · https://api-staging.example.test");
  expect(installDestinations([{ ...current, hostOrigin: undefined }])).toEqual(["Takoserver"]);
});
