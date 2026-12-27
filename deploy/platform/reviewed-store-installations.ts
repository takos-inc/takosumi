/** Operator-reviewed, immutable sources for initial installs. Never derive
 * creation authority from a Store listing, a branch, or a browser request.
 * Keep the resource budget with the reviewed commit when rotating a release.
 * Container activation and custom domains require a separate decision. */
export const stagingInstallReleases = [
  { listing: "tako/takos", git: "https://github.com/takos-inc/takos",
    path: "deploy/takoform-edge-v2", commit: "64fa816583015710c43d6c74dc3e7c14b01b26ae",
    maxAdditions: 32, resources: ["random_bytes", "tls_private_key", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_actor_namespace", "edge_worker", "edge_queue_consumer", "edge_cron_trigger"] },
  { listing: "tako/takos-storage", git: "https://github.com/takos-inc/takos-storage",
    path: "deploy/takoform-edge-v2", commit: "534a1a8ff986e06c0a63c61993884d0b9d9ec8ba",
    maxAdditions: 3, resources: ["random_bytes", "edge_object_bucket", "edge_worker"] },
  { listing: "tako/takos-office", git: "https://github.com/takos-inc/takos-office",
    path: "deploy/takoform-edge-v2", commit: "b658409446aaf6f3a01f627e7baedfa884220504",
    maxAdditions: 4, resources: ["random_bytes", "edge_object_bucket", "edge_worker"] },
  { listing: "tako/yurucommu", git: "https://github.com/takos-inc/yurucommu",
    path: "deploy/takoform-edge-v2", commit: "9c503f175147c39ae1d44eb7d13c506b282b8947",
    maxAdditions: 12, resources: ["random_bytes", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_worker", "edge_queue_consumer", "edge_cron_trigger"] },
  { listing: "tako/yurumeet", git: "https://github.com/takos-inc/yurumeet",
    path: "deploy/takoform-edge-v2", commit: "b43fe5321125abbc062dd59b0c842af258323ef8",
    maxAdditions: 12, resources: ["random_bytes", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_worker", "edge_queue_consumer", "edge_cron_trigger"] },
  { listing: "tako/takos-git", git: "https://github.com/takos-inc/takos-git",
    path: "deploy/takoform-edge-v2", commit: "be2ce965cdcbccccecfa0cafb3295ae95ecdb755",
    maxAdditions: 14, resources: ["random_bytes", "edge_object_bucket", "edge_sqlite_database", "edge_queue", "edge_actor_namespace", "edge_worker", "edge_cron_trigger", "edge_queue_consumer"] },
  { listing: "tako/vega-editor", git: "https://github.com/takos-inc/vega-editor",
    path: "deploy/takoform-edge-v2", commit: "f655c06aa33937144f51332b5b4ea9e9806c3260",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/homer", git: "https://github.com/takos-inc/homer",
    path: "deploy/takoform-edge-v2", commit: "9f26a5a0d7d6f9d5deedc956d0710134727f3df6",
    maxAdditions: 1, resources: ["edge_worker"] },
  { listing: "tako/vyline", git: "https://github.com/takos-inc/vyline",
    path: "deploy/takoform-edge-v2", commit: "b3c5da779f6b7d21302c170e9b2e0fb4b103cfad",
    maxAdditions: 7, resources: ["random_bytes", "edge_sqlite_database", "edge_sqlite_migration", "edge_kv_namespace", "edge_object_bucket", "edge_worker", "edge_cron_trigger"] },
  { listing: "tako/edge-starter", git: "https://github.com/takos-inc/takosumi-store",
    path: "examples/edge-starter", commit: "a5e643479775ab54378c6f2960d72c0279cd0740",
    maxAdditions: 2, resources: ["edge_kv_namespace", "edge_worker"] },
] as const;

/** The Host used for preparation must also serve the selected deployment.
 * No release decision in rehearsal grants permission in another environment. */
export function reviewedStoreCreation(
  environment: string | undefined,
  endpoint: string,
  source: { url: string; ref: string; path: string; modulePath: string } | undefined,
) {
  if (environment !== "staging" || endpoint !== "https://api-staging.takoserver.com" ||
    !source || source.path !== ".") return;
  const matches = stagingInstallReleases.filter((release) =>
    release.git === source.url && release.path === source.modulePath && release.commit === source.ref);
  if (matches.length !== 1) return;
  const release = matches[0]!;
  return {
    sourceCommit: release.commit, maxAdditions: release.maxAdditions,
    allowedResources: release.resources.map((type) => ({
      type,
      providerSource: type === "random_bytes" ? "registry.opentofu.org/hashicorp/random"
        : type === "tls_private_key" ? "registry.opentofu.org/hashicorp/tls"
        : "registry.opentofu.org/takos-inc/edge",
    })),
  };
}
