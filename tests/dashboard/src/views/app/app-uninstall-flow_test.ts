import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  canCompleteUninstall,
  isUninstallInProgress,
  isUninstallMissingWorkspace,
  isUninstallPolicyBlocked,
} from "../../../../../dashboard/src/views/app/app-uninstall-flow-state.ts";

const flowSource = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/app/AppUninstallFlow.tsx"),
  "utf8",
);

describe("AppUninstallFlow fail-closed state guards ([P1-2])", () => {
  test("isUninstallPolicyBlocked fails closed on warn, deny, and undefined policyStatus at waiting_approval or succeeded", () => {
    for (const status of ["waiting_approval", "succeeded"] as const) {
      for (const policyStatus of ["deny", "warn", undefined] as const) {
        expect(
          isUninstallPolicyBlocked({
            id: "run_plan",
            type: "destroy_plan",
            status,
            policyStatus,
            workspaceId: "ws_1",
          }),
          `${status}/${String(policyStatus)}`,
        ).toBe(true);
      }
      expect(
        isUninstallPolicyBlocked({
          id: "run_plan",
          type: "destroy_plan",
          status,
          policyStatus: "pass",
          workspaceId: "ws_1",
        }),
        `${status}/pass`,
      ).toBe(false);
    }

    // Running plans without policy_denied stay in progress until the decision lands.
    expect(
      isUninstallPolicyBlocked({
        id: "run_plan",
        type: "destroy_plan",
        status: "running",
        policyStatus: undefined,
        workspaceId: "ws_1",
      }),
    ).toBe(false);
    expect(
      isUninstallPolicyBlocked({
        id: "run_plan",
        type: "destroy_plan",
        status: "failed",
        errorCode: "policy_denied",
        policyStatus: undefined,
        workspaceId: "ws_1",
      }),
    ).toBe(true);
  });

  test("isUninstallMissingWorkspace detects succeeded pass destroy_plan with missing workspaceId", () => {
    expect(
      isUninstallMissingWorkspace({
        id: "run_plan",
        type: "destroy_plan",
        status: "succeeded",
        policyStatus: "pass",
        workspaceId: "",
      }),
    ).toBe(true);
    expect(
      isUninstallMissingWorkspace({
        id: "run_plan",
        type: "destroy_plan",
        status: "succeeded",
        policyStatus: "pass",
        workspaceId: "ws_1",
      }),
    ).toBe(false);
  });

  test("isUninstallInProgress stops the spinner whenever blockedReason is present", () => {
    const clear = {
      policyBlocked: false,
      runFailed: false,
      error: null,
      refusedConnectionPlan: undefined,
      applyUnconfirmed: false,
      initialLoadFailed: false,
    };
    expect(isUninstallInProgress({ ...clear, blockedReason: undefined })).toBe(true);
    expect(isUninstallInProgress({ ...clear, blockedReason: "A newer removal review is ready." })).toBe(false);
  });

  test("canCompleteUninstall blocks stale onDone calls when disposed or app is no longer current", () => {
    const succeededApply = { id: "run_apply_1", type: "destroy_apply" as const, status: "succeeded" as const };
    expect(
      canCompleteUninstall({ latest: succeededApply, removalDoneFor: undefined, disposed: false, isAppCurrent: true }),
    ).toBe(true);
    expect(
      canCompleteUninstall({ latest: succeededApply, removalDoneFor: undefined, disposed: true, isAppCurrent: true }),
    ).toBe(false);
    expect(
      canCompleteUninstall({ latest: succeededApply, removalDoneFor: undefined, disposed: false, isAppCurrent: false }),
    ).toBe(false);
    expect(
      canCompleteUninstall({ latest: succeededApply, removalDoneFor: "run_apply_1", disposed: false, isAppCurrent: true }),
    ).toBe(false);
  });

  test("AppUninstallFlow renders explicit blockedReason state, missing-workspace error, and guarded onDone", () => {
    expect(flowSource).toContain("if (isUninstallMissingWorkspace(latest))");
    expect(flowSource).toContain('setError(t("common.fetchFailedGeneric"))');
    expect(flowSource).toContain("<Match when={props.blockedReason}>");
    expect(flowSource).toContain('data-testid="app-uninstall-blocked"');
    expect(flowSource).toContain("canCompleteUninstall({");
    expect(flowSource).toContain("isAppCurrent: props.isAppCurrent?.() ?? true");
    expect(flowSource).toContain("isUninstallPolicyBlocked(runLatest())");
    expect(flowSource).toContain("blockedReason: props.blockedReason");
  });
});
