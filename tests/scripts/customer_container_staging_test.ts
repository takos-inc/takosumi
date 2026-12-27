import { expect, test } from "bun:test";
import type { ProviderConnection } from "takosumi-contract";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { validateCloudflareContainerConnection } from "../../providers/cloudflare/container-launch.ts";
import { customerStagingPin, customerStagingWorkers, hasNoCustomerWorkerRoutes, runCustomerStaging } from "../../scripts/customer-container-staging.ts";

const accountId = "b".repeat(32);
const connection: ProviderConnection = {
  id: "conn_personal", scope: "personal", status: "verified", ownerAccountId: "user_owner",
  provider: "cloudflare/cloudflare", providerSource: "registry.opentofu.org/cloudflare/cloudflare",
  materialization: "secret", envNames: ["CLOUDFLARE_API_TOKEN"], displayName: "Cloudflare",
  createdAt: "2026-11-27T00:00:00Z", updatedAt: "2026-11-27T00:00:00Z", verifiedAt: "2026-11-27T00:00:00Z",
  credentialVerification: { kind: "takosumi.credential-verification@v1",
    verifierId: "account-workers-subdomain", capabilities: ["cloudflare.account-workers-subdomain.v1"] },
  scopeHints: { providerSettings: { accountId, workersSubdomain: "test" },
    moduleInputDefaults: { cloudflare_account_id: accountId, cloudflare_workers_subdomain: "test" } },
};

async function profile() {
  const target = { connectionId: connection.id, ownerAccountId: connection.ownerAccountId,
    workspaceId: "ws_customer", imageDigest: "sha256:" + "8".repeat(64), executorId: "customer.cloudflare" };
  const revision = await stableJsonDigest(connection);
  return { kind: "cloudflare", launchAuthority: "private-container-host-v1", ...target, accountId,
    profileId: "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7),
    imageName: "runner", instance: "standard-1", serviceBindingName: "CUSTOMER_RUNNER_CLOUD_HOST",
    label: "Cloudflare Containers" };
}

test("staging private authority only sees Control and the host has no credential, database, or public URL", async () => {
  const p = await customerStagingPin(await profile(), accountId, connection);
  expect(validateCloudflareContainerConnection(connection, accountId)).toEqual({ ok: false, reason: "deployment_only_connection" });
  const database = "33333333-2222-4444-9999-111111111111";
  const { authority, host } = customerStagingWorkers(p, database);
  expect(authority.d1_databases).toEqual([{ binding: "TAKOSUMI_CONTROL_DB", database_id: database }]);
  expect(JSON.parse(authority.vars.TAKOSUMI_CLOUDFLARE_CUSTOMER_RUNNER_OWNER)).toEqual(p);
  expect(host.services).toEqual([{ binding: "CUSTOMER_RUNNER_OWNER", service: authority.name }]);
  expect(host.containers[0]?.images.runner.image).toBe("registry.cloudflare.com/" + accountId +
    "/takoserver-staging-runner@" + p.imageDigest);
  for (const config of [host, authority]) {
    expect(config.name).toEndWith("-staging");
    expect(config).toMatchObject({ workers_dev: false, preview_urls: false });
    expect(config).not.toHaveProperty("routes");
    expect(config).not.toHaveProperty("triggers");
    expect(JSON.stringify(config)).not.toContain("CLOUDFLARE_API_TOKEN");
  }
  expect(JSON.stringify(host)).not.toContain(database);
  expect(JSON.stringify(host)).not.toContain(connection.id);
  expect(JSON.stringify(host)).not.toContain(p.ownerAccountId);
  expect(() => customerStagingWorkers(p, "not-a-database")).toThrow("scope");
});

test("no other account, app host, connection revision, workspace, or endpoint can borrow a pin", async () => {
  const pin = await profile();
  for (const patch of [
    { profileId: "oci-" + "0".repeat(64) }, { accountId: "c".repeat(32) }, { connectionId: "other" },
    { ownerAccountId: "other" }, { workspaceId: "other" }, { imageName: "other" }, { instance: "lite" },
    { remoteOrigin: "https://untrusted.example" }, { serviceBindingName: "HOSTED" },
    { launchAuthority: undefined }, { imageDigest: "sha256:" + "9".repeat(64) },
  ]) await expect(customerStagingPin({ ...pin, ...patch }, accountId, connection)).rejects.toThrow("customer_staging_");
  for (const change of [{ updatedAt: "2026-11-27T00:00:01Z" }, { verifiedAt: undefined }, { status: "revoked" as const }]) {
    await expect(customerStagingPin(pin, accountId, { ...connection, ...change } as ProviderConnection))
      .rejects.toThrow("customer_staging_");
  }
  await expect(customerStagingPin(pin, "c".repeat(32), connection)).rejects.toThrow("customer_staging_");
});

test("a private Worker has explicit null or empty routes, never missing or ambiguous inventory", () => {
  expect(hasNoCustomerWorkerRoutes({ routes: null })).toBe(true);
  expect(hasNoCustomerWorkerRoutes({ routes: [] })).toBe(true);
  for (const script of [{}, { routes: undefined }, { routes: {} }, { routes: "" },
    { routes: [{ pattern: "unexpected.example/*" }] }]) {
    expect(hasNoCustomerWorkerRoutes(script)).toBe(false);
  }
});

test("private staging deploy has no production mode or anonymous create", async () => {
  for (const args of [["production"], ["host", "--pin", "/unread"], ["authority", "--pin", "relative"],
    ["plan", "--pin", "/unread", "--production"], ["host", "--pin", "/unread", "--confirmation", "x", "--reviewer", "yes"]]) {
    await expect(runCustomerStaging(args)).rejects.toThrow("arguments");
  }
});
