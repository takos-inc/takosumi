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
    ["tako/takos", "https://github.com/takos-inc/takos", "deploy/takoform-edge-v2", "85bf5020bbaf5199d1bbc2fb1925d6525ae2e092"],
    ["tako/takos-storage", "https://github.com/takos-inc/takos-storage", "deploy/takoform-edge-v2", "8f7b84dcc379512d00dd09cb2957f4551fbabed0"],
    ["tako/takos-office", "https://github.com/takos-inc/takos-office", "deploy/takoform-edge-v2", "bf73ca2b459e3b8d22a6c805a2a302915b4f3f0b"],
    ["tako/yurucommu", "https://github.com/takos-inc/yurucommu", "deploy/takoform-edge-v2", "86677da7ec6ea96d13fe8905e1834c1735ceb0ff"],
    ["tako/yurumeet", "https://github.com/takos-inc/yurumeet", "deploy/takoform-edge-v2", "b43fe5321125abbc062dd59b0c842af258323ef8"],
    ["tako/takos-git", "https://github.com/takos-inc/takos-git", "deploy/takoform-edge-v2", "14d290c4823b027fa0eac8e9c807aadfc3782e19"],
    ["tako/takos-drop", "https://github.com/takos-inc/takos-drop", "deploy/takoform-edge-v2", "b431e3a86fe650e8e8c75f22b6c703b70343f63e"],
    ["tako/takos-notes", "https://github.com/takos-inc/takos-notes", "deploy/takoform-edge-v2", "f82d3686dc0fc952dbc197f01a9436d1b01f520c"],
    ["tako/graphiql", "https://github.com/takos-inc/graphiql", "deploy/takoform-edge-v2", "7977e7443939f8c2f9fcec6037f8959a04c96aa4"],
    ["tako/json-crack", "https://github.com/takos-inc/jsoncrack.com", "deploy/takoform-edge-v2", "4117884e98758d3cf5c258e2e8cc8ab2ee34f181"],
    ["tako/cyberchef", "https://github.com/takos-inc/cyberchef", "deploy/takoform-edge-v2", "7d633ec042500df2e569e9b3aae459e9c287fb84"],
    ["tako/keeweb", "https://github.com/takos-inc/keeweb", "deploy/takoform-edge-v2", "c20644fd4cdf14ab9a46b76159ef7fd16de7836b"],
    ["tako/mermaid-live-editor", "https://github.com/takos-inc/mermaid-live-editor", "deploy/takoform-edge-v2", "34558d01694bea1f8604ed9c88db995f9f61818d"],
    ["tako/netron", "https://github.com/takos-inc/netron", "deploy/takoform-edge-v2", "857906ae1e2aa0cc08b5675614fa63557e41f71e"],
    ["tako/nomnoml", "https://github.com/takos-inc/nomnoml", "deploy/takoform-edge-v2", "8e452e3e3155e2ec2892d9a53d2dbe394a94f9f2"],
    ["tako/oklch-studio", "https://github.com/takos-inc/oklch-studio", "deploy/takoform-edge-v2", "f5470be4c6e945fa9a4bfaa1ad241c9f157a8ef5"],
    ["tako/pdfjs", "https://github.com/takos-inc/pdfjs", "deploy/takoform-edge-v2", "021f5124b0cb28fe3d65ed441ea2cb88f8f9d938"],
    ["tako/regex-vis", "https://github.com/takos-inc/regex-vis", "deploy/takoform-edge-v2", "3c8b2d72b0fc91de4c16fbeea5de91e584c9dea2"],
    ["tako/svgomg", "https://github.com/takos-inc/svgomg", "deploy/takoform-edge-v2", "dd04aa03a1d2856432db0b896431b03a97d18992"],
    ["tako/swagger-editor", "https://github.com/takos-inc/swagger-editor", "deploy/takoform-edge-v2", "17b7beec1fcbc311ecd6972fe26c28c79b893e4e"],
    ["tako/vega-editor", "https://github.com/takos-inc/vega-editor", "deploy/takoform-edge-v2", "93e0228d44f1f1763b49aadd3ec33e9ee2afe03f"],
    ["tako/homer", "https://github.com/takos-inc/homer", "deploy/takoform-edge-v2", "005492eaf5670716357d2330549dad9413c1f09c"],
    ["tako/vyline", "https://github.com/takos-inc/vyline", "deploy/takoform-edge-v2", "87affd48b6df6c11332e2bbb97803877b0494138"],
    ["tako/edge-starter", "https://github.com/takos-inc/takosumi-store", "examples/edge-starter", "a5e643479775ab54378c6f2960d72c0279cd0740"],
  ] as const;
  expect(JSON.parse(config!).candidates).toHaveLength(approved.length);
  for (const [listingId, repository, root, commit] of approved) {
    expect(storeCandidate(config, origin, { base, listingId }, repository, root, ".")).toEqual({
      commit, installerMcp: ["tako/takos-storage", "tako/takos-git", "tako/takos-drop", "tako/takos-notes"].includes(listingId),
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
