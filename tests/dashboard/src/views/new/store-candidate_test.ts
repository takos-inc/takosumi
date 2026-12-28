import { expect, test } from "bun:test";
import { storeCandidate, storeRelease } from "../../../../../dashboard/src/views/new/store-candidate.ts";
import { platformDashboardBuildEnvironment } from "../../../../../scripts/platform-worker-release.ts";

const origin = "https://app-staging.takosumi.com";
const base = "https://store-staging.takosumi.com";
const config = platformDashboardBuildEnvironment("staging").VITE_TAKOSUMI_STORE_CANDIDATES;
const path = "deploy/takoform-edge-v2";
const git = "https://github.com/takos-inc/takos";
const listing = { base, listingId: "tako/takos" };

test("only the reviewed staging modules offer their immutable Edge v2 candidates", () => {
  const approved = [
    ["tako/takos", "https://github.com/takos-inc/takos", "deploy/takoform-edge-v2", "470341a7753912e9b3d3b22a89b8bf75beecb8e3"],
    ["tako/takos-storage", "https://github.com/takos-inc/takos-storage", "deploy/takoform-edge-v2", "534a1a8ff986e06c0a63c61993884d0b9d9ec8ba"],
    ["tako/takos-office", "https://github.com/takos-inc/takos-office", "deploy/takoform-edge-v2", "b658409446aaf6f3a01f627e7baedfa884220504"],
    ["tako/yurucommu", "https://github.com/takos-inc/yurucommu", "deploy/takoform-edge-v2", "9c503f175147c39ae1d44eb7d13c506b282b8947"],
    ["tako/yurumeet", "https://github.com/takos-inc/yurumeet", "deploy/takoform-edge-v2", "b43fe5321125abbc062dd59b0c842af258323ef8"],
    ["tako/takos-git", "https://github.com/takos-inc/takos-git", "deploy/takoform-edge-v2", "be2ce965cdcbccccecfa0cafb3295ae95ecdb755"],
    ["tako/vega-editor", "https://github.com/takos-inc/vega-editor", "deploy/takoform-edge-v2", "f655c06aa33937144f51332b5b4ea9e9806c3260"],
    ["tako/homer", "https://github.com/takos-inc/homer", "deploy/takoform-edge-v2", "005492eaf5670716357d2330549dad9413c1f09c"],
    ["tako/vyline", "https://github.com/takos-inc/vyline", "deploy/takoform-edge-v2", "1b9ef1a3fd94c828a16961dc06f5fb2c3b2b9d35"],
    ["tako/edge-starter", "https://github.com/takos-inc/takosumi-store", "examples/edge-starter", "a5e643479775ab54378c6f2960d72c0279cd0740"],
  ] as const;
  expect(JSON.parse(config!).candidates).toHaveLength(approved.length);
  for (const [listingId, repository, root, commit] of approved) {
    expect(storeCandidate(config, origin, { base, listingId }, repository, root, ".")).toEqual({
      commit, installerMcp: listingId === "tako/takos-storage" || listingId === "tako/takos-git",
    });
    expect(storeCandidate(config, origin, { base, listingId }, repository, "deploy/takoform-edge-v1", ".")).toBeUndefined();
  }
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

test("installer MCP consent is offered only by one exact trusted candidate or release row", () => {
  const rule = JSON.parse(config!);
  const selected = rule.candidates.find((row: { listing: string }) => row.listing === listing.listingId);
  const flagged = JSON.stringify({ ...rule, candidates: [{ ...selected, installerMcp: true }] });
  const args = [origin, listing, git, path, "."] as const;
  const offersMcp = (...input: Parameters<typeof storeCandidate>) => storeCandidate(...input)?.installerMcp === true;
  expect(offersMcp(flagged, ...args)).toBe(true);
  expect(offersMcp(config, ...args)).toBe(false);
  expect(offersMcp(flagged, origin, { ...listing, listingId: "other" }, git, path, ".")).toBe(false);
  expect(offersMcp(flagged, origin, listing, git, "other", ".")).toBe(false);
  expect(offersMcp(flagged, origin, listing, git, path, "nested")).toBe(false);
  expect(offersMcp(JSON.stringify({ ...rule, candidates: [{ ...selected, installerMcp: true },
    { ...selected, installerMcp: true }] }), ...args)).toBe(false);
  expect(offersMcp(JSON.stringify({ ...rule, candidates: [{ ...selected, installerMcp: "true" }] }), ...args)).toBe(false);

  const release = JSON.parse(platformDashboardBuildEnvironment("staging").VITE_TAKOSUMI_STORE_RELEASES!);
  const stable = release.candidates.find((row: { listing: string }) => row.listing === "tako/beepbox");
  const stableArgs = [origin, { base, listingId: "tako/beepbox" },
    "https://github.com/takos-inc/beepbox", path, "."] as const;
  expect(storeRelease(JSON.stringify({ ...release, candidates: [{ ...stable, installerMcp: true }] }),
    ...stableArgs)?.installerMcp).toBe(true);
});

test("stable reviews pin tags and commits only in their own Store and dashboard", () => {
  const name = "tako/beepbox";
  const repository = "https://github.com/takos-inc/beepbox";
  const expected = { tag: "v2.0.0", commit: "05403aceb4c81df39254204cbad820982f3e8e90", installerMcp: false };
  for (const env of ["staging", "production"] as const) {
    const json = platformDashboardBuildEnvironment(env).VITE_TAKOSUMI_STORE_RELEASES;
    const app = env === "staging" ? origin : "https://app.takosumi.com";
    const item = { base: env === "staging" ? base : "https://store.takosumi.com", listingId: name };
    const match = (config: string | undefined) => storeRelease(config, app, item, repository, path, ".");
    expect(match(json)).toEqual(expected);
    expect(storeRelease(json, app, item, repository + "-alt", path, ".")).toBeUndefined();
    expect(storeRelease(json, app, item, repository, "another", ".")).toBeUndefined();
    expect(storeRelease(json, app, item, repository, path, "nested")).toBeUndefined();
    const rule = JSON.parse(json!);
    const entry = rule.candidates.find((row: { listing: string }) => row.listing === name);
    expect(match(JSON.stringify({ ...rule, candidates: [entry, entry] }))).toBeUndefined();
    for (const tag of [undefined, "HEAD", "v2.0.0-rc.1", "v02.0.0"]) {
      expect(match(JSON.stringify({ ...rule, candidates: [{ ...entry, tag }] }))).toBeUndefined();
    }
    expect(match(platformDashboardBuildEnvironment(env === "staging" ? "production" : "staging")
      .VITE_TAKOSUMI_STORE_RELEASES)).toBeUndefined();
    expect(match(config)).toBeUndefined();
  }
});
