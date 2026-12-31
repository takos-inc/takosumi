/** Operator-reviewed, immutable sources for initial installs. Never derive
 * creation authority from a Store listing, a branch, or a browser request.
 * Keep the resource budget with the reviewed commit when rotating a release.
 * Container activation and custom domains require a separate decision.
 * For installer MCP, pin stableJsonDigest of the compiled blueprint without
 * its bindings. Recheck the exact permission separately for each installer. */
export const stagingInstallReleases = [
  { listing: "tako/takos", git: "https://github.com/takos-inc/takos",
    path: "deploy/takoform-edge-v2", commit: "85bf5020bbaf5199d1bbc2fb1925d6525ae2e092",
    maxAdditions: 32, resources: ["random_bytes", "tls_private_key", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_actor_namespace", "edge_worker", "edge_queue_consumer", "edge_cron_trigger"] },
  { listing: "tako/takos-storage", git: "https://github.com/takos-inc/takos-storage",
    path: "deploy/takoform-edge-v2", commit: "8f7b84dcc379512d00dd09cb2957f4551fbabed0",
    installerMcp: { definitionDigest: "sha256:ef0ad3579e6bfb4f71d0933a1d799472f87185825368e3659415eb1b31e69c57" },
    maxAdditions: 3, resources: ["random_bytes", "edge_object_bucket", "edge_worker"] },
  { listing: "tako/takos-office", git: "https://github.com/takos-inc/takos-office",
    path: "deploy/takoform-edge-v2", commit: "bf73ca2b459e3b8d22a6c805a2a302915b4f3f0b",
    maxAdditions: 4, resources: ["random_bytes", "edge_object_bucket", "edge_worker"] },
  { listing: "tako/yurucommu", git: "https://github.com/takos-inc/yurucommu",
    path: "deploy/takoform-edge-v2", commit: "86677da7ec6ea96d13fe8905e1834c1735ceb0ff",
    maxAdditions: 12, resources: ["random_bytes", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_worker", "edge_queue_consumer", "edge_cron_trigger"] },
  { listing: "tako/yurumeet", git: "https://github.com/takos-inc/yurumeet",
    path: "deploy/takoform-edge-v2", commit: "b43fe5321125abbc062dd59b0c842af258323ef8",
    maxAdditions: 12, resources: ["random_bytes", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_worker", "edge_queue_consumer", "edge_cron_trigger"] },
  { listing: "tako/takos-git", git: "https://github.com/takos-inc/takos-git",
    path: "deploy/takoform-edge-v2", commit: "14d290c4823b027fa0eac8e9c807aadfc3782e19",
    installerMcp: { definitionDigest: "sha256:3d7c4699b11d2059db74d5a045cac5cd5ceb4b099afbd12cb5256fcf51c31a77" },
    // Actions and the custom domain default to disabled. Compatibility counts
    // their declarations, but only the default six additions can be created.
    declaredResources: { random_bytes: 4, edge_object_bucket: 2, edge_sqlite_database: 1,
      edge_queue: 2, edge_actor_namespace: 2, edge_container: 1, edge_worker: 1,
      edge_custom_domain: 1, edge_cron_trigger: 1, edge_queue_consumer: 1 },
    maxAdditions: 6, resources: ["random_bytes", "edge_object_bucket", "edge_sqlite_database", "edge_worker", "edge_cron_trigger"] },
  // Keep the corrected invocation policy in rehearsal until a new
  // immutable release exists. The previous tag cannot authorize new installs.
  { listing: "tako/takos-drop", git: "https://github.com/takos-inc/takos-drop",
    path: "deploy/takoform-edge-v2", commit: "b431e3a86fe650e8e8c75f22b6c703b70343f63e",
    installerMcp: { definitionDigest: "sha256:b9fe8e8ae7547a9de3c5119d19ee24028da1c64d4c4093296a6cdd0696a0c01d" },
    maxAdditions: 6, resources: ["edge_worker", "edge_sqlite_database", "edge_sqlite_migration", "random_bytes", "edge_object_bucket"] },
  // This module keeps Notes private when only its workspace integration is active.
  { listing: "tako/takos-notes", git: "https://github.com/takos-inc/takos-notes",
    path: "deploy/takoform-edge-v2", commit: "f82d3686dc0fc952dbc197f01a9436d1b01f520c",
    installerMcp: { definitionDigest: "sha256:e291b706e37d41cade336cbf66a8f36fabd874e6e0a88f629e93637be9396998" },
    maxAdditions: 5, resources: ["edge_worker", "edge_sqlite_database", "edge_sqlite_migration", "random_bytes"] },
  { listing: "tako/graphiql", git: "https://github.com/takos-inc/graphiql",
    path: "deploy/takoform-edge-v2", commit: "7977e7443939f8c2f9fcec6037f8959a04c96aa4",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/json-crack", git: "https://github.com/takos-inc/jsoncrack.com",
    path: "deploy/takoform-edge-v2", commit: "4117884e98758d3cf5c258e2e8cc8ab2ee34f181",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/cyberchef", git: "https://github.com/takos-inc/cyberchef",
    path: "deploy/takoform-edge-v2", commit: "7d633ec042500df2e569e9b3aae459e9c287fb84",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/keeweb", git: "https://github.com/takos-inc/keeweb",
    path: "deploy/takoform-edge-v2", commit: "c20644fd4cdf14ab9a46b76159ef7fd16de7836b",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/mermaid-live-editor", git: "https://github.com/takos-inc/mermaid-live-editor",
    path: "deploy/takoform-edge-v2", commit: "34558d01694bea1f8604ed9c88db995f9f61818d",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/netron", git: "https://github.com/takos-inc/netron",
    path: "deploy/takoform-edge-v2", commit: "857906ae1e2aa0cc08b5675614fa63557e41f71e",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/nomnoml", git: "https://github.com/takos-inc/nomnoml",
    path: "deploy/takoform-edge-v2", commit: "8e452e3e3155e2ec2892d9a53d2dbe394a94f9f2",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/oklch-studio", git: "https://github.com/takos-inc/oklch-studio",
    path: "deploy/takoform-edge-v2", commit: "f5470be4c6e945fa9a4bfaa1ad241c9f157a8ef5",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/pdfjs", git: "https://github.com/takos-inc/pdfjs",
    path: "deploy/takoform-edge-v2", commit: "021f5124b0cb28fe3d65ed441ea2cb88f8f9d938",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/regex-vis", git: "https://github.com/takos-inc/regex-vis",
    path: "deploy/takoform-edge-v2", commit: "3c8b2d72b0fc91de4c16fbeea5de91e584c9dea2",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/svgomg", git: "https://github.com/takos-inc/svgomg",
    path: "deploy/takoform-edge-v2", commit: "dd04aa03a1d2856432db0b896431b03a97d18992",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/swagger-editor", git: "https://github.com/takos-inc/swagger-editor",
    path: "deploy/takoform-edge-v2", commit: "17b7beec1fcbc311ecd6972fe26c28c79b893e4e",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/vega-editor", git: "https://github.com/takos-inc/vega-editor",
    path: "deploy/takoform-edge-v2", commit: "93e0228d44f1f1763b49aadd3ec33e9ee2afe03f",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/homer", git: "https://github.com/takos-inc/homer",
    path: "deploy/takoform-edge-v2", commit: "005492eaf5670716357d2330549dad9413c1f09c",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/vyline", git: "https://github.com/takos-inc/vyline",
    path: "deploy/takoform-edge-v2", commit: "87affd48b6df6c11332e2bbb97803877b0494138",
    maxAdditions: 7, resources: ["random_bytes", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_worker", "edge_cron_trigger"] },
  { listing: "tako/edge-starter", git: "https://github.com/takos-inc/takosumi-store",
    path: "examples/edge-starter", commit: "a5e643479775ab54378c6f2960d72c0279cd0740",
    maxAdditions: 2, resources: ["edge_kv_namespace", "edge_worker"] },
] as const;

// Keep the immutable review next to its budget. A new stable tag must
// resolve to this exact commit before the dashboard can offer unattended
// creation. It cannot silently inherit an earlier release's budget.
const dataResources = ["edge_worker", "edge_sqlite_database", "edge_sqlite_migration", "random_bytes"];
const profiles = {
  static: { maxAdditions: 1, resources: ["edge_worker"] },
  data: { maxAdditions: 5, resources: dataResources },
  schedule: { maxAdditions: 6, resources: [...dataResources, "edge_cron_trigger"] },
} as const;

const stableReviews = [
  ["beepbox", "beepbox", "v2.0.0", "05403aceb4c81df39254204cbad820982f3e8e90", "static"],
  ["css-grid-studio", "css-grid-studio", "v2.0.0", "29a8872c0a37495e4c6bc29842dbf3d7134885ec", "static"],
  ["dashy", "dashy", "v2.0.0", "9dbff5b910bce422f72b1205a7d63ad449a2a209", "static"],
  ["diff-studio", "diff-studio", "v2.0.0", "74db0dbfb657f03ff883d01ba15c5f370389a574", "static"],
  ["excalidraw", "excalidraw", "v2.0.0", "0b8b21e784e88e63bbb06d8a395aba40f7142d97", "static"],
  ["font-inspector", "font-inspector", "v2.0.0", "ce7735ac3bb85c0731b1e5d5ad8f8380890a952f", "static"],
  ["gltf-viewer", "gltf-viewer", "v2.0.0", "64e2d32e4dac4628c8933cbab6680116f35ae913", "static"],
  ["markmap", "markmap", "v2.0.0", "392be11b00dc788e65e914a940ee65437531c1cd", "static"],
  ["minipaint", "miniPaint", "v2.0.0", "670edfbc1fe96433f4a1e9e7bc77ab380b917e60", "static"],
  ["omni-tools", "omni-tools", "v2.0.0", "3564c7a55ef062f7b86f8f3320487b85b35e0bab", "static"],
  ["piskel", "piskel", "v2.0.0", "8e90e09e145ef83113e40ee161fdd1a2d8901995", "static"],
  ["reveal-studio", "reveal-studio", "v2.0.0", "43d3bfa59132847afb5cf694f29780e18c184d7f", "static"],
  ["scalar-api", "scalar-api", "v2.0.0", "77748f7e188314ea4b0339f0abfdcfcbd2c35f55", "static"],
  ["sqlime", "sqlime", "v2.0.0", "1e813bd07c32f1311e7a8ef7ce3da53fd29035a3", "static"],
  ["super-productivity", "super-productivity", "v2.0.0", "c1f10dd0480348c1ff866d7b907f5bf63fbe7793", "static"],
  ["takos-analytics", "takos-analytics", "v0.2.0", "ad3edba32c73d20ea1e29b0143657e61c3ac9f13", "data",
    "sha256:cf6268aabf1cf5472a25aa71dd6852c53c03ee120d5cc7aff935bc6f64e23572"],
  ["takos-forms", "takos-forms", "v0.2.0", "28ac5f610cdca58631f8091ca2d833f63c3fbdaa", "data",
    "sha256:5985d2e69ff1379f9234166113617761457c270858ef00de28f3b5aa9efc4fdb"],
  ["takos-links", "takos-links", "v0.3.0", "1d62aee552fd92bce5a3568e57f2de6abd54ebbb", "data",
    "sha256:26250f49193d9bfceda29818fd9c4a817b9788c8a2808753fad2bd6beb1bcaa1"],
  ["takos-rss", "takos-rss", "v0.2.0", "6d323fd12f649649ce8486b01678142c8e8fb117", "schedule",
    "sha256:9e61ace83414b1cca008cf059aa8108dc61e7655b44b4c38a33d90f72632fb4f"],
  ["takos-tasks", "takos-tasks", "v0.2.0", "c83ed2e957dce9ea89ef868ed98293cb8c325d84", "data",
    "sha256:d479592f4e492d87824d4d075491030f869a0e6b1003c2c410a57be3f2a1a381"],
  ["tiddlywiki", "tiddlywiki", "v2.0.0", "d0d50fe04c85ce9d17ad2d62d385e3079578e6a5", "static"],
] as const satisfies readonly (readonly [listing: string, repository: string, tag: string,
  commit: string, profile: keyof typeof profiles, installerMcpDigest?: `sha256:${string}`])[];

export const stableInstallReleases = stableReviews.map(([slug, repo, tag, commit, profile, definitionDigest]) => ({
  listing: `tako/${slug}`, git: `https://github.com/takos-inc/${repo}`,
  path: "deploy/takoform-edge-v2", tag, commit, ...profiles[profile],
  // The resource profile alone never authorizes an account binding.
  ...(definitionDigest ? { installerMcp: { definitionDigest } } : {}),
}));

/** The Host used for preparation must also serve the selected deployment.
 * No release decision in rehearsal grants permission in another environment. */
export function reviewedStoreCreation(
  environment: string | undefined,
  endpoint: string,
  source: { url: string; ref: string; path: string; modulePath: string } | undefined,
) {
  if (!source || source.path !== ".") return;
  const staging = environment === "staging" && endpoint === "https://api-staging.takoserver.com";
  const production = environment === "production" && endpoint === "https://api.takoserver.com";
  if (!staging && !production) return;
  const releases = staging ? [...stagingInstallReleases, ...stableInstallReleases] : stableInstallReleases;
  const matches = releases.filter((release) =>
    release.git === source.url && release.path === source.modulePath && release.commit === source.ref);
  if (matches.length !== 1) return;
  const release = matches[0]!;
  return {
    sourceCommit: release.commit, maxAdditions: release.maxAdditions,
    ...("installerMcp" in release ? { installerMcp: release.installerMcp } : {}),
    ...("declaredResources" in release ? { declaredResources: release.declaredResources } : {}),
    allowedResources: release.resources.map((type) => ({
      type,
      providerSource: type === "random_bytes" ? "registry.opentofu.org/hashicorp/random"
        : type === "tls_private_key" ? "registry.opentofu.org/hashicorp/tls"
        : "registry.opentofu.org/takos-inc/edge",
    })),
  };
}
