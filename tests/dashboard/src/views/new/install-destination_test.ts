import { expect, test } from "bun:test";
import { installDestination, runnerSelectionMatches } from "../../../../../dashboard/src/views/new/install-destination.ts";

test("install guidance explains supported routes without assuming an official account", () => {
  for (const prefix of ["", "registry.opentofu.org/", "registry.terraform.io/"]) {
    expect(installDestination([prefix + "cloudflare/cloudflare"])).toBe("cloudflare");
    expect(installDestination([prefix + "takos-inc/edge", prefix + "takos-inc/takoform"])).toBe("host");
  }
  for (const providers of [
    [], ["example/cloudflare"], ["example/edge"], ["other.example/takos-inc/edge"],
    ["cloudflare/cloudflare", "takos-inc/edge"], ["tako0614/takoform"],
  ]) expect(installDestination(providers)).toBeUndefined();
});

test("a browser Runner is pinned only when the account still offers the same choice", () => {
  const profiles = [{ id: "own" }, { id: "paid", operatorCompute: true as const }];
  expect(runnerSelectionMatches("own", { profiles })).toBe(true);
  expect(runnerSelectionMatches("own", { profiles, preference: { revision: 2, runnerProfileId: "own" } })).toBe(true);
  for (const runnerProfileId of ["paid", null]) {
    expect(runnerSelectionMatches("own", { profiles, preference: { revision: 2, runnerProfileId } })).toBe(false);
  }
  expect(runnerSelectionMatches("withdrawn", { profiles })).toBe(false);
  expect(runnerSelectionMatches("own", undefined)).toBe(false);
});
