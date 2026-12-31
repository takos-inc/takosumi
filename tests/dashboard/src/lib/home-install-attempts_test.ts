import { expect, test } from "bun:test";
import { ControlApiError } from "../../../../dashboard/src/lib/control-api-core.ts";
import { checkedAttemptRecoveries, type AttemptDetailRead } from "../../../../dashboard/src/lib/home-install-attempts.ts";

test("a transient detail failure keeps other checked recoveries and marks the list incomplete", async () => {
  const result = await checkedAttemptRecoveries(
    ["old-failed", "waiting"],
    () => true,
    async (id): Promise<AttemptDetailRead<{ id: string; action: "continue" }>> => {
      if (id === "old-failed") return { kind: "transient" };
      return { kind: "checked", value: { id, action: "continue" } };
    },
  );

  expect(result).toEqual({
    items: [{ id: "waiting", action: "continue" }],
    incomplete: true,
  });
});

test("permission failures remain fatal and stale reads publish no prior rows", async () => {
  await expect(checkedAttemptRecoveries(["denied"], () => true, async () => {
    throw new ControlApiError(401, "unauthorized", "session expired");
  })).rejects.toMatchObject({ status: 401 });

  let current = true;
  const stale = await checkedAttemptRecoveries(["old", "new"], () => current, async id => {
    if (id === "old") current = false;
    return { kind: "checked" as const, value: { id } };
  });
  expect(stale).toEqual({ items: [], incomplete: false });
});

test("a currently forbidden detail can be skipped without marking the read incomplete", async () => {
  const result = await checkedAttemptRecoveries(["removed", "waiting"], () => true, async id => {
    if (id === "removed") return { kind: "checked" as const };
    return { kind: "checked" as const, value: { id } };
  });
  expect(result).toEqual({ items: [{ id: "waiting" }], incomplete: false });
});
