import { expect, test } from "bun:test";
import {
  committedStateVersionIdForApply,
  readAppliedRunStateVersion,
} from "../../../../dashboard/src/lib/applied-run-state-version.ts";
import {
  ControlApiError,
  type PublicStateVersion,
  type Run,
} from "../../../../dashboard/src/lib/control-api.ts";

const key = {
  runId: "apply_1", capsuleId: "cap_1", workspaceId: "ws_1",
  environment: "production", stateVersionId: "sv_1",
};
const version: PublicStateVersion = {
  id: "sv_1", workspaceId: "ws_1", capsuleId: "cap_1",
  environment: "production", generation: 4, createdByRunId: "apply_1",
  createdAt: "2026-12-12T00:00:00.000Z",
};

function readers(reply: () => Promise<PublicStateVersion> = async () => version) {
  const calls: string[] = [];
  return {
    calls,
    getStateVersion: async (id: string) => { calls.push(`get:${id}`); return reply(); },
    listStateVersions: async (id: string) => { calls.push(`list:${id}`); return [version]; },
  };
}

test("only the exact successful Apply receipt selects the direct StateVersion", () => {
  const run = {
    id: "apply_1", planRunId: "plan_1", type: "apply", status: "succeeded",
    executionEvidence: {
      action: "apply", outcome: "committed", runId: "apply_1", planRunId: "plan_1",
      commit: { stateVersionId: "sv_1" },
    },
  } as Run;
  expect(committedStateVersionIdForApply(run)).toBe("sv_1");
  expect(committedStateVersionIdForApply({ ...run, id: "other" })).toBeUndefined();
  expect(committedStateVersionIdForApply({ ...run, planRunId: "other" })).toBeUndefined();
  expect(committedStateVersionIdForApply({ ...run, status: "failed" })).toBeUndefined();
  expect(committedStateVersionIdForApply({ ...run, type: "destroy_apply" })).toBeUndefined();
});

test("a receipt reads one version and never walks the paged history", async () => {
  const api = readers();
  expect(await readAppliedRunStateVersion(key, api)).toEqual(version);
  expect(api.calls).toEqual(["get:sv_1"]);
});

test("the direct route replaces a three-page history read with one HTTP request", async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const path = String(input);
    requests.push(path);
    if (path === "/api/v1/state-versions/sv_1") return Response.json({ stateVersion: version });
    if (path.includes("cursor=page_2")) return Response.json({ stateVersions: [], nextCursor: "page_3" });
    if (path.includes("cursor=page_3")) return Response.json({ stateVersions: [version] });
    return Response.json({ stateVersions: [], nextCursor: "page_2" });
  }) as typeof fetch;
  try {
    expect(await readAppliedRunStateVersion(key)).toEqual(version);
    expect(requests).toEqual(["/api/v1/state-versions/sv_1"]);
    requests.length = 0;
    expect(await readAppliedRunStateVersion({ ...key, stateVersionId: undefined })).toEqual(version);
    expect(requests).toHaveLength(3);
    expect(requests.every((path) => path.includes("/capsules/cap_1/state-versions"))).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a lagging exact record stays unsettled without fetching history", async () => {
  const api = readers(async () => { throw new ControlApiError(404, "not_found", "missing"); });
  expect(await readAppliedRunStateVersion(key, api)).toBeUndefined();
  expect(api.calls).toEqual(["get:sv_1"]);
});

test("legacy Runs and an absent direct route retain history fallback", async () => {
  const legacy = readers();
  expect(await readAppliedRunStateVersion({ ...key, stateVersionId: undefined }, legacy)).toEqual(version);
  expect(legacy.calls).toEqual(["list:cap_1"]);

  const oldServer = readers(async () => { throw new ControlApiError(404, "route_not_found", "missing route"); });
  expect(await readAppliedRunStateVersion(key, oldServer)).toEqual(version);
  expect(oldServer.calls).toEqual(["get:sv_1", "list:cap_1"]);

  await expect(readAppliedRunStateVersion({ ...key, stateVersionId: "different_receipt" }, oldServer))
    .rejects.toMatchObject({ code: "invalid_state_version_response" });
});

test("wrong Run, Capsule, Workspace, environment, generation and refusal fail closed", async () => {
  for (const wrong of [
    { createdByRunId: "other" }, { capsuleId: "other" }, { workspaceId: "other" },
    { environment: "other" }, { generation: 0 }, { generation: 4.5 }, { id: "other" },
  ]) {
    const api = readers(async () => ({ ...version, ...wrong }));
    await expect(readAppliedRunStateVersion(key, api)).rejects.toMatchObject({
      code: "invalid_state_version_response",
    });
    expect(api.calls).toEqual(["get:sv_1"]);
  }
  const denied = readers(async () => { throw new ControlApiError(403, "forbidden", "denied"); });
  await expect(readAppliedRunStateVersion(key, denied)).rejects.toMatchObject({ status: 403 });
  expect(denied.calls).toEqual(["get:sv_1"]);
});
