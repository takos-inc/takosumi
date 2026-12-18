import { expect, test } from "bun:test";
import { runnerPreferenceKey, readRunnerPreference } from "../../../../dashboard/src/lib/runner-preference.ts";

test("Runner choices are scoped to principal, account and workspace", () => {
  const base = { subject: "user", accountId: "owner", workspaceId: "space" };
  const key = runnerPreferenceKey(base);
  for (const field of Object.keys(base)) {
    expect(runnerPreferenceKey({ ...base, [field]: "other" })).not.toBe(key);
  }
  expect(runnerPreferenceKey({ ...base, workspaceId: undefined })).not.toBe(key);
});

test("missing settings use the service default, unreadable or malformed settings block fallback", () => {
  const read = (value: string | null) => readRunnerPreference("k", { getItem: () => value } as Storage);
  expect(read(null)).toBe("");
  expect(read("")).toBe("");
  expect(read("team-1")).toBe("team-1");
  for (const bad of ["https://example.org", " ", "a".repeat(129)]) expect(read(bad)).toBeNull();
  expect(readRunnerPreference("k", { getItem() { throw new Error("unavailable"); } } as unknown as Storage)).toBeNull();
});
