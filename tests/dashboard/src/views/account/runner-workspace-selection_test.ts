import { expect, test } from "bun:test";
import { runnerSettingsWorkspaceId } from "../../../../../dashboard/src/views/account/components/runner-workspace-selection.ts";

const personal = { id: "personal-a", type: "personal" as const, ownerUserId: "account-a" };
const team = { id: "team-a", type: "organization" as const, ownerUserId: "account-b" };

test("a fresh account chooses only its authorized sole or unique personal Space", () => {
  expect(runnerSettingsWorkspaceId([team], "", "", "account-a")).toBe("team-a");
  expect(runnerSettingsWorkspaceId([personal, team], "", "", "account-a")).toBe("personal-a");
  expect(runnerSettingsWorkspaceId([team, { ...team, id: "team-b" }], "", "", "account-a")).toBe("");
  expect(runnerSettingsWorkspaceId([personal, { ...personal, id: "personal-b" }], "", "", "account-a")).toBe("");
});

test("stale browser and removed explicit choices cannot silently switch scope", () => {
  expect(runnerSettingsWorkspaceId([personal, team], "", "stored-elsewhere", "account-a")).toBe("personal-a");
  expect(runnerSettingsWorkspaceId([personal, team], "", "team-a", "account-a")).toBe("team-a");
  expect(runnerSettingsWorkspaceId([personal, team], "team-a", "personal-a", "account-a")).toBe("team-a");
  expect(runnerSettingsWorkspaceId([personal], "team-a", "personal-a", "account-a")).toBe("");
  expect(runnerSettingsWorkspaceId([{ ...personal, archivedAt: "2026-12-26" }, team], "", "personal-a", "account-a"))
    .toBe("team-a");
});
