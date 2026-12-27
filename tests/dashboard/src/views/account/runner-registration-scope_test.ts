import { expect, test } from "bun:test";
import type { ListRunnerRegistrationsResponse, RunnerRegistration } from "takosumi-contract";
import { registrationMatchesScope, registrationsForScope } from "../../../../../dashboard/src/views/account/components/runner-registration-scope.ts";

const registration = (id: string, workspaceId?: string): RunnerRegistration => ({
  id, profileId: "profile", connectionId: "connection", hostOptionId: "host",
  ...(workspaceId ? { workspaceId } : {}), destinationLabel: "Cloud",
  imageDigest: `sha256:${"a".repeat(64)}`, revision: 1, status: "active",
});

test("an account catalog cannot make Workspace registrations qualify for personal installs", () => {
  const personal = registration("personal");
  const first = registration("first", "workspace-a");
  const second = registration("second", "workspace-b");
  const catalog: ListRunnerRegistrationsResponse = { options: [], registrations: [first, personal, second] };
  expect(registrationsForScope(catalog)).toEqual([personal]);
  expect(registrationsForScope(catalog, "workspace-a")).toEqual([first]);
  expect(registrationMatchesScope(first)).toBe(false);
  expect(registrationMatchesScope(personal, "workspace-a")).toBe(false);
  expect(registrationMatchesScope(personal)).toBe(true);
  expect(registrationMatchesScope(second, "workspace-b")).toBe(true);
});
