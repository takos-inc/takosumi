import { expect, test } from "bun:test";
import { acceptsAppExecutionReview } from "../../../../accounts/service/src/control/app-execution-review.ts";
import {
  appExecutionFixture as fixture, owner, profile, capsuleId,
} from "../../../helpers/deploy-control/app_execution_review_fixture.ts";

test("approval input is limited to the current app execution actions", () => {
  const app = "/api/v1/capsules/" + capsuleId;
  for (const action of ["plan", "retry-initial-plan", "configuration-plans", "destroy-plan", "uninstall"]) {
    expect(acceptsAppExecutionReview("POST", app + "/" + action)).toBe(true);
    expect(acceptsAppExecutionReview("GET", app + "/" + action)).toBe(false);
  }
  for (const action of ["rollback-plan", "rollback-plan-if-current"]) {
    expect(acceptsAppExecutionReview("POST", "/api/v1/state-versions/sv_current/" + action)).toBe(true);
  }
  expect(acceptsAppExecutionReview("DELETE", app)).toBe(true);
  for (const path of [app, app + "/abandon", app + "/force-remove", app + "/members", app + "/plan/other",
    "/api/v1/connections/login", "/extensions/hosted/api/v1/capsules/cap_1/plan", "/api/v1/billing"]) {
    expect(acceptsAppExecutionReview("POST", path)).toBe(false);
  }
});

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
