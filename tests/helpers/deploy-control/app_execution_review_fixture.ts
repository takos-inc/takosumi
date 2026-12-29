import { expect } from "bun:test";
import { createTakosumiService } from "../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import { OpenTofuControllerError } from "../../../core/domains/deploy-control/errors.ts";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { InMemoryAccountsStore } from "../../../accounts/service/src/store.ts";
import { handleControlRoute } from "../../../accounts/service/src/control-routes.ts";
import type { ControlPlaneOperations } from "../../../accounts/service/src/control-operations.ts";
import { seedCapsuleModel } from "./model_fixture.ts";
import type { AppExecutionApproval } from "takosumi-contract/capsules";

export const owner = "user_test";
export const profile = DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
const token = "session-review-A";
export const capsuleId = "cap_1234567890abcdef";
const workspaceId = "ws_app_review";
export async function appExecutionFixture(installed = true, provider: "operator" | "customer" = "operator", actor = owner) {
  const db = new InMemoryOpenTofuControlStore();
  const { capsule } = await seedCapsuleModel(db, {
    workspaceId, capsuleId, requiredProviders: [], installConfig: { runnerId: profile },
  });
  if (actor !== owner) {
    const workspace = (await db.getWorkspace(workspaceId))!;
    await db.putWorkspace({ ...workspace, ownerUserId: actor });
    await db.putWorkspaceMember({
      id: "member_review", workspaceId, accountId: actor, roles: ["owner"], status: "active",
      createdAt: workspace.createdAt, updatedAt: workspace.updatedAt,
    });
  }
  if (installed) await db.putCapsule({ ...capsule, status: "active", currentStateGeneration: 1,
    currentStateVersionId: "state-reviewed" });
  const { operations: core } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api", runtimeEnv: { TAKOSUMI_DEV_MODE: "1" }, opentofuControlStore: db,
  });
  await core.appOwnership!.initializeOwnershipIfMissing({ capsuleId, ownerAccountId: actor,
    ownershipEpoch: 0, managementState: "active", managementEpoch: 0, storageRoot: "apps/" + capsuleId });
  const accounts = new InMemoryAccountsStore();
  const now = Date.now();
  accounts.saveAccount({ subject: actor, createdAt: now, updatedAt: now });
  for (const sessionId of [token, "session-review-B"]) {
    accounts.saveAccountSession({ sessionId, subject: actor, createdAt: now, expiresAt: now + 600_000 });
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
        connectionId: "my-cloud", revision: selection.generation, destinationLabel: "My Cloud",
        imageDigest: "sha256:" + "a".repeat(64) }],
      options: [{ hostOptionId: "host", connectionId: "my-cloud", costOwner: "customer",
        standardImageDigest: "sha256:" + "a".repeat(64), expectedConnectionRevision: selection.connection }],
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
  return { db, call, approvals, selection, accounts, operations };
}

export async function readyInitialRetry(f: Awaited<ReturnType<typeof appExecutionFixture>>) {
  const capsule = (await f.db.getCapsule(capsuleId))!;
  const sourceId = capsule.sourceId!;
  await f.db.putCapsuleCompatibilityReport({
    id: "caprep_selected", sourceId, sourceSnapshotId: "snap_fixture",
    modulePath: ".", level: "ready", findings: [], providerPackages: [],
    rootProviderRequirements: [], resources: [], dataSources: [], provisioners: [],
    createdAt: capsule.createdAt,
  });
  await f.db.putCapsule({ ...capsule, status: "error", compatibilityStatus: "ready",
    compatibilityReportId: "caprep_selected" });
}
