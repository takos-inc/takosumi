import { expect, test } from "bun:test";
import { reviewedRepository, storeCandidate, storeRelease } from "../../../../../dashboard/src/views/new/store-candidate.ts";
import { platformDashboardBuildEnvironment } from "../../../../../scripts/platform-worker-release.ts";

const origin = "https://app-staging.takosumi.com";
const base = "https://store-staging.takosumi.com";
const path = "deploy/takoform-edge-v2";
const git = "https://github.com/takos-inc/yurucommu";
const listing = { base, listingId: "tako/yurucommu" };
// No app is under rehearsal now, so the selection rules use their own example.
const commit = "0123456789abcdef0123456789abcdef01234567";
const config: string | undefined = JSON.stringify({ origin, store: base,
  candidates: [{ listing: listing.listingId, git, path, commit }] });

test("no unpublished candidate is offered while every listed app has a release", () => {
  expect(JSON.parse(platformDashboardBuildEnvironment("staging").VITE_TAKOSUMI_STORE_CANDIDATES!).candidates).toEqual([]);
  expect(platformDashboardBuildEnvironment("production").VITE_TAKOSUMI_STORE_CANDIDATES).toBeUndefined();
});

test("a rehearsal offers only its immutable Edge v2 candidate", () => {
  expect(storeCandidate(config, origin, listing, git, path, ".")).toEqual({ commit, installerMcp: false });
  expect(storeCandidate(config, origin, listing, git, "deploy/takoform-edge-v1", ".")).toBeUndefined();
});

test("a different server, listing, origin, repository, root or module cannot select the candidate", () => {
  expect(storeCandidate(config, "https://app.takosumi.com", listing, git, path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, { ...listing, base: base + ".example" }, git, path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, { base, listingId: "tako/yurumeet" }, git, path, ".")).toBeUndefined();
  expect(storeCandidate(config, origin, listing, git + "-core", path, ".")).toBeUndefined();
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

test("published releases with their own resources, repository or path are offered as stable", () => {
  const { VITE_TAKOSUMI_STORE_RELEASES: releases, VITE_TAKOSUMI_STORE_CANDIDATES: rehearsals } =
    platformDashboardBuildEnvironment("staging");
  for (const [listingId, repository, root, tag, commit, installerMcp] of [
    ["tako/yurucommu", "yurucommu", path, "v2.5.13", "1a3c882b0f89b0751669576fdd8645f87c31eec4", false],
    ["tako/yurumeet", "yurumeet", path, "v0.2.10", "83b7e99a9e3df0c0d93c2d8578b7c1e0427fb7aa", false],
    ["tako/takos", "takos", path, "v0.12.15", "d59ce80192ba6371f4e8bef36928fcc852b50956", false],
    ["tako/takos-storage", "takos-storage", path, "v0.3.7", "3a97d2f2b739d457649f08ea57439a3a22c09b91", true],
    ["tako/takos-office", "takos-office", path, "v0.3.9", "ff8e00f5af333dcaa5d65346d25a2169ffadd8a3", false],
    ["tako/takos-git", "takos-git", path, "v0.8.1", "6b3edfe01432496260e7fb634a169261093d90c7", true],
    ["tako/takos-drop", "takos-drop", path, "v0.3.1", "b431e3a86fe650e8e8c75f22b6c703b70343f63e", true],
    ["tako/takos-notes", "takos-notes", path, "v0.3.1", "f82d3686dc0fc952dbc197f01a9436d1b01f520c", true],
    ["tako/vyline", "vyline", path, "v2.2.1", "87affd48b6df6c11332e2bbb97803877b0494138", false],
    ["tako/json-crack", "jsoncrack.com", path, "v2.0.1", "4117884e98758d3cf5c258e2e8cc8ab2ee34f181", false],
    ["tako/edge-starter", "takosumi-store", "examples/edge-starter", "v0.2.1", "a5e643479775ab54378c6f2960d72c0279cd0740", false],
  ] as const) {
    const url = `https://github.com/takos-inc/${repository}`;
    expect(storeRelease(releases, origin, { base, listingId }, url, root, ".")).toEqual({ tag, commit, installerMcp });
    expect(storeCandidate(rehearsals, origin, { base, listingId }, url, root, ".")).toBeUndefined();
  }
  expect(JSON.parse(releases!).candidates).toHaveLength(45);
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

test("only a repository without a reviewed release is announced as not in the store", () => {
  const releases = platformDashboardBuildEnvironment("staging").VITE_TAKOSUMI_STORE_RELEASES;
  expect(reviewedRepository(releases, origin, git)).toBe(true);
  expect(reviewedRepository(releases, origin, `${git}.git`)).toBe(true);
  expect(reviewedRepository(releases, origin, "https://github.com/someone/yurucommu")).toBe(false);
  expect(reviewedRepository(releases, "https://app.example.test", git)).toBe(false);
  for (const config of [undefined, "{", "null", "{}"]) {
    expect(reviewedRepository(config, origin, git)).toBe(false);
  }
  expect(reviewedRepository(releases, origin, undefined)).toBe(false);
});
