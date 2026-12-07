import { expect, test } from "bun:test";
import { runGroupMemberHref, runGroupReturnHref } from "../../../../../dashboard/src/lib/run-group-links.ts";

test("group member links carry only an encoded internal group hint", () => {
  expect(runGroupMemberHref("run/1", "rg/a")).toBe("/runs/run%2F1?from=run-group&group=rg%2Fa");
});

test("group return requires the authorized Run's exact group", () => {
  const run = { runGroupId: "rg_history" };
  expect(runGroupReturnHref(run, "?from=run-group&group=rg_history")).toBe("/run-groups/rg_history");
  for (const search of [
    "?from=run-group&group=rg_other",
    "?from=run-group&group=rg_history&group=rg_other",
    "?from=run-group&from=app-history&group=rg_history",
    "?from=https://elsewhere.example&group=rg_history",
    "?from=run-group&group=/elsewhere",
  ]) expect(runGroupReturnHref(run, search)).toBeUndefined();
  expect(runGroupReturnHref(undefined, "?from=run-group&group=rg_history")).toBeUndefined();
  expect(runGroupReturnHref({}, "?from=run-group&group=rg_history")).toBeUndefined();
});
