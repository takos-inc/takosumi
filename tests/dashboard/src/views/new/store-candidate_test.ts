import { expect, test } from "bun:test";
import { storeCandidate } from "../../../../../dashboard/src/views/new/store-candidate.ts";
import { platformDashboardBuildEnvironment } from "../../../../../scripts/platform-worker-release.ts";

const origin = "https://app-staging.takosumi.com";
const base = "https://store-staging.takosumi.com";
const config = platformDashboardBuildEnvironment("staging").VITE_TAKOSUMI_STORE_CANDIDATES;
const path = "deploy/takoform-edge-v1";
const git = "https://github.com/takos-inc/takos";
const listing = { base, listingId: "tako/takos" };

test("the staging build offers only the two exact reviewed Edge sources", () => {
  expect(storeCandidate(config, origin, listing, git, path, ".")).toBe("925907b72604e98e22ca4b0f95829f2dbab2f930");
  expect(storeCandidate(config, origin, { base, listingId: "tako/takos-storage" }, git + "-storage", path, "."))
    .toBe("7c9c1c4328b29c724b6b67573ff7c80909fa459f");
  expect(platformDashboardBuildEnvironment("production").VITE_TAKOSUMI_STORE_CANDIDATES).toBeUndefined();
});

test("a different server, listing, origin, repository, root or module cannot select the candidate", () => {
  expect(storeCandidate(config, "https://app.takosumi.com", listing, git, path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, { ...listing, base: base + ".example" }, git, path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, { base, listingId: "tako/takos-storage" }, git, path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, listing, git + "-storage", path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, listing, git, "deploy/takoform", ".")).toBeUndefined();
  expect(storeCandidate(config, origin, listing, git, path, "other")).toBeUndefined();
  expect(storeCandidate(config, origin, undefined, git, path, ".")).toBeUndefined();
});

test("missing, ambiguous and mutable suggestions are ignored", () => {
  const rule = JSON.parse(config!);
  for (const value of [undefined, "{", JSON.stringify({ ...rule, candidates: [...rule.candidates, ...rule.candidates] }),
    JSON.stringify({ ...rule, candidates: [{ ...rule.candidates[0], commit: "main" }] })]) {
    expect(storeCandidate(value, origin, listing, git, path, ".")).toBeUndefined();
  }
});
