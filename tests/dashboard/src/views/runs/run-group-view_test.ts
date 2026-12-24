import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const sourcePath = resolve(
  import.meta.dir,
  "../../../../../dashboard/src/views/runs/RunGroupView.tsx",
);

const source = readFileSync(sourcePath, "utf8");

describe("RunGroupView", () => {
  test("keeps grouped updates service-first instead of execution-id-first", () => {
    expect(source).toContain('class="wa-run-group-list"');
    expect(source).toContain("RunGroupMemberRow");
    expect(source).toContain('t("runGroup.openService")');
    expect(source).toContain('t(review() ? "runGroup.openRun" : "runGroup.openStatus")');
    expect(source).toContain('<summary>{t("run.details.title")}</summary>');
    expect(source).not.toContain('class="wa-run-group-details"');
    expect(source).not.toContain('t("run.details.runId")');
    expect(source).not.toContain('header: "Run"');
    expect(source).not.toContain("<DataTable");
    expect(source).not.toContain("<KVList items={items()} />");
    expect(en["runGroup.title"]).toBe("App updates");
    expect(en["runGroup.openRun"]).toBe("Review change");
    expect(ja["runGroup.openRun"]).toBe("変更内容を開く");
    expect(en["runGroup.openStatus"]).toBe("View status");
    expect(ja["runGroup.openStatus"]).toBe("状態を確認");
    expect(en["runGroup.groupId"]).toBe("Update ID");
    expect(ja["runGroup.groupId"]).toBe("更新 ID");
    expect(en["runGroup.members"]).not.toContain("executions");
    expect(ja["runGroup.members"]).not.toContain("実行");
  });

  test("grouped approval is retired: no approve button, a notice instead", () => {
    // POST /api/v1/run-groups/:id/approve answers 410 run_group_retired
    // (TASK-0118 P9.1-g); a button that can only fail must not be offered.
    expect(source).not.toContain("approveRunGroup");
    expect(source).not.toContain("runGroup.approveAll");
    expect(source).not.toContain("useConfirmDialog");
    expect(source).toContain('t("runGroup.approvalRetired")');
    expect(en["runGroup.approvalRetired"].length).toBeGreaterThan(0);
    expect(ja["runGroup.approvalRetired"]).toContain("1 つずつ");
    expect("runGroup.approveAll" in en).toBe(false);
    expect("runGroup.approveAll" in ja).toBe(false);
    const controlApi = readFileSync(
      resolve(import.meta.dir, "../../../../../dashboard/src/lib/control-api.ts"),
      "utf8",
    );
    expect(controlApi).not.toContain("approveRunGroup");
  });

  test("keeps a running grouped update live: poll while non-terminal + manual refresh", () => {
    // A grouped update executes over minutes; a single static createResource
    // read would never show members progressing. Mirror RunView's fallback
    // poll: ~5s while any member run is non-terminal, visibility-aware.
    expect(source).toContain("RUN_GROUP_POLL_MS");
    expect(source).toContain("RUN_GROUP_POLL_MAX_MS");
    expect(source).toContain("MAX_RUN_GROUP_ERROR_POLLS");
    expect(source).toContain("isTerminalRunStatus");
    expect(source).toContain("anyMemberActive");
    expect(source).toContain("visibilitychange");
    expect(source).toContain(
      "const delay = Math.min(RUN_GROUP_POLL_MS * 2 ** failures, RUN_GROUP_POLL_MAX_MS);",
    );
    // Manual refresh affordance in the header — busy ONLY for a user click,
    // never on the 5s poll refetch (that flickered and evicted focus).
    expect(source).toContain('t("common.refresh")');
    expect(source).toContain("onClick={() => void manualRefresh()}");
    expect(source).toContain("busy={manualRefreshing()}");
    expect(source).not.toContain("busy={group.loading}");
    // Slow >5s responses must not overlap while a read is already in flight.
    expect(source).toContain(
      "if (!pageVisible() || !anyMemberActive() || group.loading) return;",
    );
    // Initial-error Retry button mirrors manualRefreshing() busy state.
    const emptyState = source.slice(
      source.indexOf("<Match when={groupError() && !snapshot()}>"),
      source.indexOf("<Match when={snapshot()}>"),
    );
    expect(emptyState).toContain("busy={manualRefreshing()}");
    expect(emptyState).toContain('t("common.retry")');
    // Poll re-render must not flash the skeleton over live rows, and route
    // switches clear stale errors via the scope-bound groupError() accessor.
    expect(source).toContain(
      "<Match when={!snapshot() && group.loading && !groupError()}>",
    );
  });

  test("survives a transient poll failure: keep last payload, keep polling", () => {
    // One failed 5s refetch used to swap the member list for an EmptyState
    // and permanently stop the poll (an errored resource read returns false
    // from anyMemberActive). Keep rendering the last good snapshot with a
    // quiet inline notice; the EmptyState is reserved for a failed INITIAL
    // load (which now offers a retry).
    expect(source).toContain("const [receivedSnapshot, setSnapshot] = createSignal");
    expect(source).toContain("<Match when={groupError() && !snapshot()}>");
    expect(source).toContain("<Match when={snapshot()}>");
    expect(source).toContain('t("runGroup.refreshFailed")');
    expect(source).toContain('t("common.retry")');
    // The poll gate reads the snapshot, not the (throwing) errored resource.
    expect(source).toMatch(
      /anyMemberActive = createMemo\(\(\) => \{\s*\n\s*const current = snapshot\(\);/,
    );
    expect(ja["runGroup.refreshFailed"].length).toBeGreaterThan(0);
    expect(en["runGroup.refreshFailed"].length).toBeGreaterThan(0);
  });

  test("member rows are distinguishable: visible service name + named links", () => {
    // Five identical サービスを開く/変更内容を開く rows are unusable out of
    // context — resolve capsule names (best-effort, cached) and carry them in
    // the visible text + aria-labels.
    expect(source).toContain("listCapsulesCached");
    expect(source).toContain("capsuleNames()");
    expect(source).toContain(
      't("runGroup.openServiceAria", { name: name()! })',
    );
    expect(source).toContain('t(review() ? "runGroup.openRunAria" : "runGroup.openStatusAria", { name: name()! })');
    expect(source).toContain('{name() ?? t("runGroup.openService")}');
    expect(ja["runGroup.openServiceAria"]).toContain("{name}");
    expect(en["runGroup.openServiceAria"]).toContain("{name}");
    expect(ja["runGroup.openRunAria"]).toContain("{name}");
    expect(en["runGroup.openRunAria"]).toContain("{name}");
    expect(ja["runGroup.openStatusAria"]).toContain("{name}");
    expect(en["runGroup.openStatusAria"]).toContain("{name}");
  });

  test("encodes opaque run identifiers in member links", () => {
    expect(source).toContain("href={runGroupMemberHref(run().id, props.groupId)}");
  });

  test("retires old rows on route switch or authoritative denial", () => {
    expect(source).toContain("value?.runGroup.id === groupId()");
    expect(source).toContain("error.status === 403");
    expect(source).toContain("error.status === 404");
    expect(source).toContain("if (readRetired()) setSnapshot(undefined)");
    expect(source).toContain("state && state.scope === readScope()");
    expect(source).toContain("<Match when={groupError() && !snapshot()}>");
  });

  test("wraps long service names inside RunGroup member cards without clipping", () => {
    const css = readFileSync(
      resolve(import.meta.dir, "../../../../../dashboard/src/views/runs/RunGroupView.css"),
      "utf8",
    );
    const serviceRule = css.match(/\.wa-run-group-service\s*\{[^}]*\}/u)?.[0];
    expect(serviceRule).toBeDefined();
    expect(serviceRule).toContain("min-width: 0;");
    expect(serviceRule).toContain("overflow-wrap: anywhere;");
  });

  test('announces member progress politely ("3/5 完了") for assistive tech', () => {
    expect(source).toContain('aria-live="polite"');
    expect(source).toContain('role="status"');
    expect(source).toContain('t("runGroup.progressStatus"');
    expect(ja["runGroup.progressStatus"]).toContain("{done}");
    expect(ja["runGroup.progressStatus"]).toContain("{total}");
    expect(en["runGroup.progressStatus"]).toContain("{done}");
    expect(en["runGroup.progressStatus"]).toContain("{total}");
  });
});
