import { expect, test } from "bun:test";
import { operatorExecution, type ApprovedPreparation } from "../../../worker/src/operator_execution.ts";
import { InMemoryOpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../core/adapters/secret-store/memory.ts";
import { StaticSecretConnectionVault } from "../../../core/adapters/vault/mod.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../providers/registry.ts";
import type { ProviderConnection } from "takosumi-contract/connections";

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

async function fixture() {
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
    approved: async (): Promise<ApprovedPreparation|undefined> => undefined,
  };
  const manager = operatorExecution({
    profile, image: "ghcr.io/test/runner@" + digest, endpoint, vault,
    endpointEnv: "TAKOFORM_ENDPOINT", tokenEnv: "TAKOFORM_TOKEN",
    select: async () => conn, approved: () => state.approved(),
    binding: { fetch: async (req: Request) => {
      requests.push(req);
      const u = new URL(req.url);
      if (u.origin !== "https://execution.internal" || req.redirect !== "manual") throw new Error("Untrusted Host");
      if (u.pathname === "/v1/compute/review") return state.review();
      if (u.pathname === "/v1/compute/jobs") return Response.json(await req.clone().json());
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
