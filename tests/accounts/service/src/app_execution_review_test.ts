import { expect, test } from "bun:test";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { handleControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";
import type { AppExecutionApproval } from "takosumi-contract/capsules";

const owner = "user_test";
const profile = DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
const token = "session-review-A";
const capsuleId = "cap_1234567890abcdef";
const workspaceId = "ws_app_review";
async function fixture(installed = true, provider: "operator" | "customer" = "operator") {
  const db = new InMemoryOpenTofuControlStore();
  const { capsule } = await seedCapsuleModel(db, {
    workspaceId, capsuleId, requiredProviders: [], installConfig: { runnerId: profile },
  });
  if (installed) await db.putCapsule({ ...capsule, status: "active", currentStateGeneration: 1,
    currentStateVersionId: "state-reviewed" });
  const { operations: core } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api", runtimeEnv: { TAKOSUMI_DEV_MODE: "1" }, opentofuControlStore: db,
  });
  await core.appOwnership!.initializeOwnershipIfMissing({ capsuleId, ownerAccountId: owner,
    ownershipEpoch: 0, managementState: "active", managementEpoch: 0, storageRoot: "apps/" + capsuleId });
  const accounts = new InMemoryAccountsStore();
  const now = Date.now();
  accounts.saveAccount({ subject: owner, createdAt: now, updatedAt: now });
  for (const sessionId of [token, "session-review-B"]) {
    accounts.saveAccountSession({ sessionId, subject: owner, createdAt: now, expiresAt: now + 600_000 });
  }
  const approvals: AppExecutionApproval[] = [];
  const selection = { price: "prep_" + "b".repeat(64), connection: "sha256:" + "1".repeat(64),
    generation: 1, running: true, exhausted: false };
  const plan = async (_id: string, input: {appExecutionApproval?: AppExecutionApproval}) => {
    expect(input.appExecutionApproval).toBeDefined();
    approvals.push(input.appExecutionApproval!);
    throw new OpenTofuControllerError("failed_precondition", "Plan entry reached");
  };
  const operations = {
    ...core,
    createCapsulePlan: plan, createCapsuleDestroyPlan: plan, createInitialCapsuleRetryPlan: plan,
    listRunnerProfiles: async () => ({
      runnerProfiles: [{ id: profile, name: "Confirmed host", lifecycle: { state: "active" },
        availability: { state: selection.running ? "available" : "unavailable" } }],
      runnerConnectionNames: { [profile]: "Test compute" },
      operatorRunnerProfileIds: provider === "operator" ? [profile] : [],
    }),
    defaultInstallComputeProvider: () => provider,
    readOperatorInstallExecutionReview: async () => selection.exhausted
      ? { status: "spending_limit_reached" } : { status: "ready", priceReviewId: selection.price },
    customerRunnerApprovalRequired: () => provider === "customer",
    runnerRegistrations: { list: async () => ({
      registrations: [{ id: "reg", profileId: profile, status: "active", hostOptionId: "host", workspaceId,
        connectionId: "my-cloud", revision: selection.generation, destinationLabel: "My Cloud" }],
      options: [{ hostOptionId: "host", connectionId: "my-cloud", costOwner: "customer",
        expectedConnectionRevision: selection.connection }],
    }) },
  } as unknown as ControlPlaneOperations;
  async function call(suffix: string, reviewId?: string, opts: {
    token?: string; key?: string; body?: unknown; method?: string;
  } = {}) {
    const url = new URL("https://app.example.test/api/v1/capsules/" + capsuleId + suffix);
    const response = await handleControlRoute({
      request: new Request(url, {
        method: opts.method ?? "POST",
        headers: { authorization: "Bearer " + (opts.token ?? token),
          ...(opts.key ? { "idempotency-key": opts.key } : {}),
          ...(reviewId ? { "x-takosumi-execution-approval": "confirm:" + reviewId } : {}),
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      }),
      url, store: accounts, operations,
    });
    expect(response).toBeDefined();
    return response!;
  }
  return { db, call, approvals, selection };
}

async function readReview(r: Response, action: string, provider = "operator"): Promise<string> {
  expect(r.status).toBe(409);
  expect(r.headers.get("cache-control")).toContain("no-store");
  const result = await r.json();
  expect(result.error.code).toBe("app_execution_review_required");
  const offer = result.error.details.executionReview;
  expect(offer).toMatchObject({ action, capsuleId, runnerProfileId: profile, computeProvider: provider });
  expect(offer.reviewId).toMatch(/^aer_[0-9]{13}_[a-f0-9]{32}_[a-f0-9]{64}$/u);
  expect(Object.keys(offer).sort()).toEqual(["action", "capsuleId", "computeProvider", "destinationLabel", "reviewId", "runnerProfileId"]);
  return offer.reviewId;
}

test("initial retry binds its cost review to the session, report, key and current price", async () => {
  const f = await fixture(false);
  const retry = "/retry-initial-plan";
  const input = { key: "retry:key", body: { compatibilityReportId: "caprep_selected" } };
  const id = await readReview(await f.call(retry, undefined, input), "retry-initial");
  expect(f.approvals).toHaveLength(0);
  for (const change of [{ key: "another" }, { body: { compatibilityReportId: "other" } },
    { token: "session-review-B" }]) {
    const refused = await f.call(retry, id, { ...input, ...change });
    expect((await refused.json()).error.code).toBe("app_execution_review_changed");
  }
  await f.call("/plan", id, input);
  const price = f.selection.price;
  f.selection.price = "prep_" + "c".repeat(64);
  expect((await (await f.call(retry, id, input)).json()).error.code).toBe("app_execution_review_changed");
  f.selection.price = price;
  expect(f.approvals).toHaveLength(0);
  await f.call(retry, id, input);
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({
    actor: owner, action: "retry-initial", operation: "create", computeProvider: "operator",
    priceReviewId: price, reviewId: id, ownershipEpoch: 0, appManagementEpoch: 0,
  });
});

test("customer cloud approval follows its current registration and connection", async () => {
  const f = await fixture(true, "customer");
  const id = await readReview(await f.call("/plan"), "plan", "customer");
  f.selection.generation++;
  expect((await (await f.call("/plan", id)).json()).error.code).toBe("app_execution_review_changed");
  f.selection.generation--;
  f.selection.connection = "sha256:" + "2".repeat(64);
  expect((await (await f.call("/plan", id)).json()).error.code).toBe("app_execution_review_changed");
  expect(f.approvals).toHaveLength(0);
  const fresh = await readReview(await f.call("/plan"), "plan", "customer");
  await f.call("/plan", fresh);
  expect(f.approvals[0]).toMatchObject({ reviewId: fresh, operation: "update", computeProvider: "customer",
    baseStateGeneration: 1, currentStateVersionId: "state-reviewed", registrationId: "reg", connectionRevision: f.selection.connection });
});

test("reservation stays private and cancellation is free when compute is unavailable", async () => {
  const f = await fixture();
  const id = await readReview(await f.call("/uninstall"), "uninstall");
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  expect((await f.call("/destroy-plan", id)).status).toBe(409);
  const scheduled = await f.call("/uninstall", id);
  expect(scheduled.status).toBe(202);
  const view = await scheduled.text();
  expect(view).not.toContain("appExecutionApproval");
  expect(view).not.toContain(id);
  expect((await f.db.getCapsule(capsuleId))?.uninstall?.requester?.appExecutionApproval)
    .toMatchObject({ reviewId: id, operation: "destroy" });
  f.selection.running = false;
  expect((await f.call("/cancel-uninstall")).status).toBe(200);
  expect(f.approvals).toHaveLength(0);
});

test("immediate removal and teardown Plan cannot share an offer or start before review", async () => {
  const f = await fixture();
  const path = "?immediate=true";
  const removal = { method: "DELETE", key: "remove:once" };
  const id = await readReview(await f.call(path, undefined, removal), "remove-now");
  const plan = await readReview(await f.call("/destroy-plan"), "destroy-plan");
  expect((await f.call(path, plan, removal)).status).toBe(409);
  expect((await f.call("/destroy-plan", id)).status).toBe(409);
  expect(f.approvals).toHaveLength(0);
  await f.call(path, id, removal);
  expect(f.approvals[0]).toMatchObject({ reviewId: id, action: "remove-now", operation: "destroy" });
});

test("retired, expired and over-budget compute do not start paid work", async () => {
  const f = await fixture();
  const id = await readReview(await f.call("/plan"), "plan");
  const expired = id.replace(/^aer_[0-9]{13}/, "aer_" + (Date.now() - 301_000));
  expect((await f.call("/plan", expired)).status).toBe(409);
  f.selection.running = false;
  expect((await f.call("/plan", id)).status).toBe(503);
  f.selection.running = true;
  f.selection.exhausted = true;
  expect((await (await f.call("/plan", id)).json()).error.code).toBe("runner_spending_limit_reached");
  expect(f.approvals).toHaveLength(0);
});
