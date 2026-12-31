import { expect, test } from "bun:test";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { stableInstallReleases, stagingInstallReleases, reviewedStoreCreation } from "../../../deploy/platform/reviewed-store-installations.ts";
import { operatorExecution, type ApprovedPreparation } from "../../../worker/src/operator_execution.ts";
import { InMemoryOpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../core/adapters/secret-store/memory.ts";
import { StaticSecretConnectionVault } from "../../../core/adapters/vault/mod.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../providers/registry.ts";
import type { ProviderConnection } from "takosumi-contract/connections";
import { deterministicInitialCapsuleId, deterministicPlanRunId } from "../../../core/domains/install-plans/source-reservation.ts";

const accountId = "test-owner";
const profile = "profile-1";
const endpoint = "https://api-staging.takoserver.com";
const digest = "sha256:" + "b".repeat(64);
const offer = {
  eligible: true, unitMicros: 10_000, maximumSeconds: 600, maximumMicros: 100_000,
  contractRevision: "takoserver-compute-work-v1", imageDigest: digest,
  priceReviewId: "cpr_" + "c".repeat(64),
};
const settings = { accountId, runnerProfileId: profile };
const run = { action: "source_sync", runId: "ssr_1", workspaceId: "ws_1" };

test("combined install review pins both distinct work prices to one current Host offer", async () => {
  const { manager, requests, state } = await fixture();
  const initial = await manager.review(settings);
  if (initial.status !== "ready") throw new Error("Expected preparation review");
  expect(initial.totalInstallMaximumMicros).toBe(200_000);
  const installPlanId = "gip_0123456789abcdef";
  const scope = { accountId, runnerProfileId: profile, runnerPreferenceRevision: 1,
    installPlanId, capsuleId: deterministicInitialCapsuleId(installPlanId),
    planRunId: deterministicPlanRunId(installPlanId) };
  const combined = await manager.reviewInitialInstallBudget(scope);
  expect(combined).toMatchObject({ status: "ready", totalInstallMaximumMicros: 200_000,
    preparationPriceReviewId: initial.priceReviewId });
  if (combined.status !== "ready") throw new Error("Expected combined review");
  expect(combined.planApplyPriceReviewId).not.toBe(combined.preparationPriceReviewId);
  expect(requests.at(-2)?.headers.get("x-execution-work")).toBeNull();
  expect(requests.at(-1)?.headers.get("x-execution-work")).toBe(scope.planRunId);
  let quote = 0;
  state.review = () => Response.json({ ...offer, priceReviewId: ++quote % 2
    ? offer.priceReviewId : "cpr_" + "d".repeat(64) });
  expect(await manager.reviewInitialInstallBudget(scope)).toEqual({ status: "unavailable" });
  expect(await manager.reviewInitialInstallBudget({ ...scope, capsuleId: "cap_wrong" }))
    .toEqual({ status: "unavailable" });
  expect(requests.every((request) => request.method === "GET")).toBe(true);
});

test("a prepared install quotes only its remaining work after the original Host offer rotates", async () => {
  const { manager, requests, state, conn } = await fixture(false, "staging");
  const installPlanId = "gip_0123456789abcdef";
  const release = stableInstallReleases.find(item => item.listing === "tako/yurucommu")!;
  const installSource = { url: release.git, ref: release.commit, path: ".", modulePath: release.path };
  const input = { ...settings, runnerPreferenceRevision: 1, installPlanId, installSource,
    capsuleId: deterministicInitialCapsuleId(installPlanId), planRunId: deterministicPlanRunId(installPlanId) };
  const first = await manager.reviewInitialInstallBudget(input);
  if (first.status !== "ready" || !first.createScope) throw new Error("Missing initial offer");

  state.review = () => Response.json({ ...offer, priceReviewId: "cpr_" + "d".repeat(64) });
  const current = await manager.review({ ...input, stage: "plan_apply" });
  if (current.status !== "ready") throw new Error("Missing remaining price");
  expect(current.priceReviewId).not.toBe(first.planApplyPriceReviewId);
  const count = requests.length;
  expect(await manager.reviewPreparedInstall(input)).toEqual({
    status: "ready", planApplyPriceReviewId: current.priceReviewId, maximumMicros: 100_000,
    createScope: first.createScope, connectionUpdatedAt: conn.updatedAt,
  });
  expect(requests).toHaveLength(count + 1);
  expect(requests.at(-1)?.headers.get("x-execution-work")).toBe(input.planRunId);
  for (const change of [{ planRunId: "other" }, { capsuleId: "other" },
    { runnerPreferenceRevision: 0 }, { installSource: { ...installSource, ref: "main" } },
    { installSource: { ...installSource, modulePath: "." } }]) {
    expect(await manager.reviewPreparedInstall({ ...input, ...change })).toEqual({ status: "unavailable" });
  }
  expect(requests).toHaveLength(count + 1);
  state.review = () => Response.json({ ...offer, maximumMicros: 200_000 });
  expect(await manager.reviewPreparedInstall(input)).toEqual({ status: "unavailable" });
  state.review = () => Response.json({ status: "spending_limit_reached" }, { status: 402 });
  expect(await manager.reviewPreparedInstall(input)).toEqual({ status: "spending_limit_reached" });
  // Even an approval recorded just before another image/offer change
  // cannot launch jobs at that changed offer.
  state.approved = async () => ({ ...input, stage: "plan_apply", phase: "plan",
    workId: input.planRunId, appId: input.capsuleId, priceReviewId: current.priceReviewId });
  const runInput = { action: "plan", runId: input.planRunId, workspaceId: "ws_1", capsuleId: input.capsuleId };
  state.review = () => Response.json({ ...offer, imageDigest: "sha256:" + "a".repeat(64),
    priceReviewId: "cpr_" + "d".repeat(64) });
  const previous = requests.length;
  await expect(manager.provision(runInput, accountId)).rejects.toThrow();
  state.review = () => Response.json(offer);
  await expect(manager.provision(runInput, accountId)).rejects.toThrow();
  expect(requests).toHaveLength(previous + 2);
  expect(requests.slice(previous).every((request) => request.url.endsWith("/review"))).toBe(true);
  expect(requests.every((request) => request.method === "GET")).toBe(true);
});

test("a reviewed first install can create only its pinned resources with the current Host connection", async () => {
  const { manager, requests } = await fixture(false, "staging");
  const installPlanId = "gip_0123456789abcdef";
  const release = stableInstallReleases.find(item => item.listing === "tako/yurucommu")!;
  const source = { url: release.git, ref: release.commit, path: ".", modulePath: release.path };
  const args = { accountId, runnerProfileId: profile, runnerPreferenceRevision: 1, installPlanId,
    capsuleId: deterministicInitialCapsuleId(installPlanId), planRunId: deterministicPlanRunId(installPlanId) };
  const reviewed = await manager.reviewInitialInstallBudget({ ...args, installSource: source });
  if (reviewed.status !== "ready") throw new Error("Expected reviewed Store install");
  expect(reviewed.createScope).toMatchObject({ runnerProfileId: profile, sourceCommit: release.commit,
    connectionId: "conn_1", maxAdditions: 12 });
  expect(reviewed.createScope?.allowedResources).toContainEqual({
    type: "edge_worker", providerSource: "registry.opentofu.org/takos-inc/edge",
  });
  expect(reviewed.createScope?.allowedResources).toContainEqual({
    type: "random_bytes", providerSource: "registry.opentofu.org/hashicorp/random",
  });
  expect(await manager.reviewInitialInstallBudget(args)).not.toHaveProperty("createScope");
  for (const change of [{ ref: "main" }, { url: source.url + "-copy" }, { path: "nested" },
    { modulePath: "." }, { ref: "0".repeat(40) }]) {
    expect(reviewedStoreCreation("staging", endpoint, { ...source, ...change })).toBeUndefined();
  }
  expect(reviewedStoreCreation("production", endpoint, source)).toBeUndefined();
  expect(reviewedStoreCreation("staging", "https://another.example", source)).toBeUndefined();
  expect(requests.every((request) => request.method === "GET")).toBe(true);
});

test("app operation review pins Capsule and action without a future Plan id", async () => {
  const { manager, requests, state } = await fixture();
  const settings = { accountId, workspaceId: "ws_1", runnerProfileId: profile,
    stage: "app_operation" as const, appOperation: "update" as const, capsuleId: "cap_1" };
  const reviewed = await manager.review(settings);
  if (reviewed.status !== "ready") throw new Error("Expected app review");
  expect(await manager.review({ ...settings, planRunId: "plan_1" })).toEqual(reviewed);
  expect(await manager.review({ ...settings, appOperation: "destroy" })).not.toEqual(reviewed);
  state.approved = async () => ({ ...settings, phase: "plan", planRunId: "plan_1",
    workId: "plan_1", appId: "cap_1", priceReviewId: reviewed.priceReviewId });
  const lease = await manager.provision({ action: "plan", runId: "plan_1",
    workspaceId: "ws_1", capsuleId: "cap_1" }, accountId);
  const job = requests.find((request) => request.url.endsWith("/jobs"));
  const body = await job?.clone().json() as Record<string, unknown> | undefined;
  expect(body).toMatchObject({ workId: "plan_1", appId: "cap_1", phase: "plan",
    planRunId: "plan_1", appOperation: "update", priceReviewId: offer.priceReviewId });
  expect(body).not.toHaveProperty("revisionId");
  expect(body).not.toHaveProperty("savedSnapshotOnly");
  await lease.cleanup();
});

test("configuration compatibility uses its own Run identity without a Plan or revision", async () => {
  const { manager, requests, state } = await fixture();
  const settings = { accountId, workspaceId: "ws_1", runnerProfileId: profile,
    stage: "app_operation" as const, appOperation: "update" as const, capsuleId: "cap_1" };
  const reviewed = await manager.review(settings);
  if (reviewed.status !== "ready") throw new Error("Expected app review");
  state.approved = async () => ({ ...settings, phase: "compatibility_check",
    workId: "ccr_1234567890abcdef", appId: "cap_1", savedSnapshotOnly: true,
    priceReviewId: reviewed.priceReviewId });
  const lease = await manager.provision({ action: "compatibility_check",
    runId: "ccr_1234567890abcdef", workspaceId: "ws_1", capsuleId: "cap_1" }, accountId);
  const review = requests.findLast((request) => request.url.endsWith("/review"));
  expect(review?.headers.get("x-execution-work")).toBe("ccr_1234567890abcdef");
  const job = requests.find((request) => request.url.endsWith("/jobs"));
  const body = await job?.clone().json() as Record<string, unknown> | undefined;
  expect(body).toMatchObject({ appOperation: "update", phase: "compatibility_check",
    workId: "ccr_1234567890abcdef", appId: "cap_1", savedSnapshotOnly: true });
  expect(body).not.toHaveProperty("planRunId");
  expect(body).not.toHaveProperty("revisionId");
  expect(body).not.toHaveProperty("installPlanId");
  await lease.cleanup();
});

async function fixture(organizationScoped = false, environment?: string) {
  const store = new InMemoryOpenTofuControlStore();
  const vault = new StaticSecretConnectionVault({
    store, newId: () => "conn_1",
    crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: "test-passphrase-0123456789-abcdef-0123456789" }),
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find((recipe) => recipe.id === id),
  });
  const registration = await vault.register({
    scope: "personal", provider: "registry.opentofu.org/takos-inc/edge",
    credentialRecipe: { id: "takoform-v1", authMode: "token", secretPartition: "provider-credentials" },
    values: { TAKOFORM_ENDPOINT: endpoint, TAKOFORM_TOKEN: "fixture-authorization" },
  }, undefined, accountId);
  const conn: ProviderConnection = { ...registration, status: "verified", verifiedAt: new Date().toISOString() };
  await store.putConnection(conn);
  const requests: Request[] = [];
  const state = {
    review: () => Response.json(offer),
    job: async (req: Request) => Response.json(await req.clone().json()),
    approved: async (): Promise<ApprovedPreparation|undefined> => undefined,
  };
  const manager = operatorExecution({
    profile, image: "ghcr.io/test/runner@" + digest, endpoint, vault, organizationScoped, environment,
    endpointEnv: "TAKOFORM_ENDPOINT", tokenEnv: "TAKOFORM_TOKEN",
    select: async () => conn, approved: () => state.approved(),
    binding: { fetch: async (req: Request) => {
      requests.push(req);
      const u = new URL(req.url);
      if (u.origin !== "https://execution.internal" || req.redirect !== "manual") throw new Error("Untrusted Host");
      if (u.pathname === "/v1/compute/review") return state.review();
      if (u.pathname === "/v1/compute/jobs") return await state.job(req);
      return new Response(null, { status: u.pathname.endsWith("retire") ? 204 : 200 });
    } },
  });
  return { manager, requests, state, store, conn, vault };
}

test("Host credentials remain private and the fresh app grant is bound to one identity", async () => {
  const { manager, requests, state, store, conn } = await fixture();
  const read = await manager.review(settings);
  expect(read.status).toBe("ready");
  if (read.status !== "ready") throw new Error("Expected review");
  expect(JSON.stringify(read)).not.toContain("fixture-authorization");
  expect(await manager.review({ ...settings, accountId: "other" })).toEqual({ status:"connection_unverified" });
  const plan = await manager.review({ ...settings, stage:"plan_apply", runnerPreferenceRevision:1,
    installPlanId:"install_1", capsuleId:"cap_1", planRunId:"plan_1" });
  expect(plan.status).toBe("ready");
  expect(plan).not.toEqual(read);
  expect(requests.map((r) => r.method)).toEqual(["GET", "GET"]);
  await expect(manager.provision(run, accountId)).rejects.toThrow();
  state.approved = async () => ({...settings, phase:"source_sync", workId:"install_1", appId:"cap_1",
    priceReviewId: read.priceReviewId });
  const lease = await manager.provision(run,accountId);
  expect(lease.runnerUrl).toMatch(/^https:\/\/execution\.internal\/v1\/tasks\/[a-f0-9]{64}\/[a-f0-9-]{36}\/relay$/);
  expect(lease.runnerAuthToken).not.toBe("fixture-authorization");
  await lease.cleanup();
  expect(requests.map((r) => r.method)).toEqual(["GET","GET","GET","POST","GET","POST"]);
  expect(requests[3]?.headers.get("authorization")).toBe("Bearer fixture-authorization");
  const body = await requests[3]?.text();
  expect(body).not.toContain(lease.runnerAuthToken);
  expect(body).not.toContain("fixture-authorization");
  expect(body).toContain(offer.priceReviewId);
  expect(requests[4]?.headers.get("authorization")).toBe("Bearer " + lease.runnerAuthToken);
  await store.putConnection({ ...conn, status:"revoked" });
  expect(await manager.review(settings)).toEqual({status:"unavailable"});
  expect(requests).toHaveLength(6);
});

test("reject a changed offer, revoked approval, cross-account access, redirects and unknown tariff",async () => {
  const {manager,requests,state,vault,conn}=await fixture();
  let invoked=false;
  await expect(vault.withVerifiedStoredConnection(conn,"someone",async()=>{ invoked=true; })).rejects.toThrow();
  expect(invoked).toBe(false);
  const read = await manager.review(settings);
  if (read.status !== "ready") throw new Error("Expected review");
  let check = 0;
  state.approved = async () => ++check === 1 ? {...settings,phase:"source_sync",
    workId:"install_1",appId:"cap_1",priceReviewId:read.priceReviewId} : undefined;
  await expect(manager.provision(run,accountId)).rejects.toThrow();
  expect(check).toBe(2);
  for (const change of [{unitMicros: 12_000}, {maximumSeconds:601}, {maximumMicros:101_000},
    {imageDigest:"sha256:"+"0".repeat(64)}, {contractRevision:"other"}]) {
    state.review = () => Response.json({...offer,...change});
    expect(await manager.review(settings)).toEqual({status:"unavailable"});
  }
  state.review = () => Response.redirect("https://invalid.example/pay");
  expect(await manager.review(settings)).toEqual({status:"unavailable"});
  state.review = () => Response.json({status:"spending_limit_reached"},{status:402});
  expect(await manager.review(settings)).toEqual({status:"spending_limit_reached"});
  state.review = () => Response.json({detail:"payment_required"},{status:503});
  expect(await manager.review(settings)).toEqual({status:"unavailable"});
  expect(requests.every((r)=>r.method === "GET")).toBe(true);
});

const organization = "org_ts_" + "d".repeat(32);
const other = "org_ts_" + "e".repeat(32);
test("only the reviewed organization can start, reach and retire the private production job", async () => {
  const { manager, requests, state } = await fixture(true);
  state.review = () => Response.json({ ...offer, organization });
  state.job = async req => Response.json({ ...await req.clone().json() as object, organization });
  const read = await manager.review(settings);
  if (read.status !== "ready") throw new Error("Expected review");
  expect(Object.keys(read).sort()).toEqual(["priceReviewId", "status", "totalInstallMaximumMicros"]);
  expect(JSON.stringify(read)).not.toContain(organization);
  state.approved = async () => ({ ...settings, phase: "source_sync", workId: "install_1",
    appId: "cap_1", priceReviewId: read.priceReviewId });
  state.review = () => Response.json({ ...offer, organization: other });
  expect(await manager.review(settings)).not.toEqual(read);
  await expect(manager.provision(run, accountId)).rejects.toThrow();
  expect(requests.every(request => request.method === "GET")).toBe(true);
  state.review = () => Response.json({ ...offer, organization });
  const lease = await manager.provision(run, accountId);
  expect(lease.runnerUrl.startsWith("https://execution.internal/v1/organizations/" + organization + "/tasks/")).toBe(true);
  await lease.cleanup();
  const job = requests.find(request => request.url.endsWith("/jobs"));
  expect(job?.headers.get("x-execution-organization")).toBe(organization);
  expect(requests.filter(req => req !== job).every(req => !req.headers.has("x-execution-organization"))).toBe(true);
  expect(requests.slice(-2).map(req => req.url)).toEqual([lease.runnerUrl + "/healthz",
    lease.runnerUrl.replace(/\/relay$/u, "/retire")]);
  expect(requests.slice(-2).every(req => req.headers.get("authorization") === "Bearer " + lease.runnerAuthToken)).toBe(true);
});

test("wrong-scope offers and replies never redirect a lease or leak the ephemeral token", async () => {
  const staging = await fixture();
  staging.state.review = () => Response.json({ ...offer, organization });
  expect(await staging.manager.review(settings)).toEqual({ status: "unavailable" });
  const { manager, state, requests } = await fixture(true);
  for (const invalid of [undefined, null, "", 23, "org_wb_" + "a".repeat(32), other.toUpperCase(), organization + "/tasks", [organization]]) {
    state.review = () => Response.json({ ...offer, organization: invalid });
    expect(await manager.review(settings)).toEqual({ status: "unavailable" });
  }
  state.review = () => Response.json({ ...offer, organization });
  const read = await manager.review(settings);
  if (read.status !== "ready") throw new Error("Expected review");
  state.approved = async () => ({ ...settings, phase: "source_sync", workId: "install_1",
    appId: "cap_1", priceReviewId: read.priceReviewId });
  for (const invalid of [undefined, other, "lost"]) {
    state.job = async req => {
      if (invalid === "lost") throw Error("lost");
      return Response.json({ ...await req.clone().json() as object, organization: invalid });
    };
    await expect(manager.provision(run, accountId)).rejects.toThrow();
    const last = requests.slice(-3);
    expect(last.map(req => req.method)).toEqual(["GET", "POST", "POST"]);
    expect(last[2]?.url).toContain("/organizations/" + organization + "/tasks/");
    expect(last[2]?.url.endsWith("/retire")).toBe(true);
  }
  expect(requests.some(req => req.url.includes(other) || req.url.endsWith("/healthz"))).toBe(false);
});

async function installerMcpFor(listing: string) {
  const titles: Record<string, string> = {
    "tako/takos-analytics": "Takos Analytics", "tako/takos-drop": "Takos Drop",
    "tako/takos-forms": "Takos Forms", "tako/takos-links": "Takos Links",
    "tako/takos-notes": "Takos Notes", "tako/takos-rss": "Takos RSS",
    "tako/takos-tasks": "Takos Tasks", "tako/takos-git": "Takos Git", "tako/takos-storage": "Takos Storage",
  };
  const title = titles[listing];
  if (!title) return;
  return { definitionDigest: await stableJsonDigest({
    key: "mcp", name: listing.slice("tako/".length) + ".mcp",
    spec: {
      type: "mcp.server", version: "2025-11-25",
      document: { transport: "streamable-http", display: { title } },
      inputs: { endpoint: { source: "capsule_output", outputName: "mcp_url" } },
      access: { visibility: "workspace", resourceUriInput: "endpoint" },
    },
  }) };
}

test("a previous rehearsal revision cannot authorize a new automatic installation", () => {
  const release = stableInstallReleases.find(item => item.listing === "tako/yurucommu")!;
  const previous = { url: release.git, ref: "9c503f175147c39ae1d44eb7d13c506b282b8947",
    path: ".", modulePath: release.path };
  expect(reviewedStoreCreation("staging", endpoint, previous)).toBeUndefined();
});

test("superseded app revisions confer no automatic creation authority in either environment", () => {
  const prior = [
    ["jsoncrack.com", "7baa044d594c00d0cd43092fc104ba9b323b9e07"],
    ["graphiql", "0c4e7d46e71371582d425d98604240a25318b3c8"],
    ["graphiql", "69d7dccd32ba7b6e38ff23e9d7eaf3b5959e248a"],
    ["jsoncrack.com", "65fad6480d944c4da9df01b37510343496ebffc1"],
    ["cyberchef", "62527151a084f612bdc663afa7dec2138c3e2f6a"],
    ["keeweb", "6a1599c35a6e3685f51be7a8ec779ef8c28fd64a"],
    ["mermaid-live-editor", "ad1cbac51cd318e279f21f8c8ae1f53e92329ccc"],
    ["mermaid-live-editor", "e2370825cf97ffb9f84aad1d8be26279cbbfe408"],
    ["netron", "e5df0793340449299de140a1a02734c491a19e45"],
    ["nomnoml", "e17d252ec694563ad8d8a7d8d94b5ed7a80aade1"],
    ["oklch-studio", "292ec98051a7f08bd5b4f1cfc203000ebe98c8d8"],
    ["pdfjs", "0415e3cb0879ba079affc7d7938687b082daa558"],
    ["regex-vis", "360fd4035bbfcf0ff778e943e1331609b22bc75c"],
    ["svgomg", "6aae36156ec0e454e3ce6d7eeabe9e1220edbfef"],
    ["swagger-editor", "6739e5705e9ecc1cefafbc49a78a4e661e483e22"],
    ["vega-editor", "6df66216352bd4e06ab7f5fd69c6f3d6ca05b613"],
    ["vega-editor", "f655c06aa33937144f51332b5b4ea9e9806c3260"],
    ["vega-editor", "24b0bba601d1ddbeeeda1be6dc7f078fd5173187"],
    ["takos", "35b0b86994d92173df57547668845a1696016887"],
    ["vyline", "1b9ef1a3fd94c828a16961dc06f5fb2c3b2b9d35"],
    ["takos-git", "d7eff6650ed132358fdce83a70e66f496f21a0dc"],
    ["takos-storage", "543a3ab2db2228888d760afd9d50770b95f4aaed"],
    ["takos-office", "8bf5d493cbc3eb327b79011c73e18a32ac10181d"],
    ["takos-drop", "87537c66bcf4335b3f79f6d06a3507294e2e87be"],
    ["takos-notes", "0e4f8b33aeed6faf07511533ba1f98ccd6d05f4a"],
    ["takos", "85bf5020bbaf5199d1bbc2fb1925d6525ae2e092"],
    ["takos-storage", "8f7b84dcc379512d00dd09cb2957f4551fbabed0"],
    ["takos-office", "bf73ca2b459e3b8d22a6c805a2a302915b4f3f0b"],
    ["takos-git", "14d290c4823b027fa0eac8e9c807aadfc3782e19"],
    ["takos", "968ea69272afadca4fc36b4a3e3800b3bfa03f1b"],
    ["takos-git", "926a9ed4cf832b3f55e3376596589d165be75bad"],
    ["takos-office", "32a262dca715aa5a56b36bc3cb05df7e6b86d5ec"],
    ["yurucommu", "86677da7ec6ea96d13fe8905e1834c1735ceb0ff"],
    ["yurumeet", "b43fe5321125abbc062dd59b0c842af258323ef8"],
  ] as const;
  for (const [repo, ref] of prior) {
    const source = { url: `https://github.com/takos-inc/${repo}`, ref, path: ".", modulePath: "deploy/takoform-edge-v2" };
    expect(reviewedStoreCreation("staging", endpoint, source)).toBeUndefined();
    expect(reviewedStoreCreation("production", "https://api.takoserver.com", source)).toBeUndefined();
  }
});

test("stable modules are unique and bound to their own Host, immutable revision and budget", async () => {
  const releases = [...stableInstallReleases, ...stagingInstallReleases];
  expect(new Set(releases.map(r => r.listing)).size).toBe(releases.length);
  const production = "https://api.takoserver.com";
  for (const release of stableInstallReleases) {
    const source = { url: release.git, ref: release.commit, path: ".", modulePath: release.path };
    const review = reviewedStoreCreation("production", production, source);
    expect(review?.sourceCommit).toBe(release.commit);
    expect(review?.maxAdditions).toBe(release.maxAdditions);
    expect(review?.installerMcp).toEqual(await installerMcpFor(release.listing));
    expect(reviewedStoreCreation("production", production, { ...source, ref: "0".repeat(40) })).toBeUndefined();
    expect(review?.allowedResources.map(item => item.type)).toEqual(release.resources);
    expect(reviewedStoreCreation("staging", endpoint, source)).toEqual(review);
    expect(reviewedStoreCreation("staging", production, source)).toBeUndefined();
    expect(reviewedStoreCreation("production", endpoint, source)).toBeUndefined();
    expect(reviewedStoreCreation("production", production, { ...source, ref: release.tag })).toBeUndefined();
    if (release.listing === "tako/takos-git") {
      expect(review?.declaredResources?.edge_container).toBe(1);
      expect(review?.declaredResources?.edge_custom_domain).toBe(1);
      expect(review?.maxAdditions).toBe(6);
      expect(review?.allowedResources.map(item => item.type)).toEqual([
        "random_bytes", "edge_object_bucket", "edge_sqlite_database", "edge_worker", "edge_cron_trigger",
      ]);
    } else expect(review?.declaredResources).toBeUndefined();
  }
  for (const release of stagingInstallReleases) {
    const approved = reviewedStoreCreation("staging", endpoint, {
      url: release.git, ref: release.commit, path: ".", modulePath: release.path,
    });
    expect(approved?.sourceCommit).toBe(release.commit);
    expect(approved?.maxAdditions).toBe(release.maxAdditions);
    expect(approved?.allowedResources.map(item => item.type)).toEqual(release.resources);
    expect(approved?.installerMcp).toEqual(await installerMcpFor(release.listing));
    expect(approved?.declaredResources).toBeUndefined();
    expect(reviewedStoreCreation("production", production, {
      url: release.git, ref: release.commit, path: ".", modulePath: release.path,
    })).toBeUndefined();
  }
});
