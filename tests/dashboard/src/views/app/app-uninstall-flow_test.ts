import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";
import {
  canCompleteUninstall,
  confirmsCapsuleRemoval,
  isUninstallInProgress,
  isUninstallMissingWorkspace,
  isUninstallPolicyBlocked,
} from "../../../../../dashboard/src/views/app/app-uninstall-flow-state.ts";

const flowSource = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/app/AppUninstallFlow.tsx"),
  "utf8",
);

describe("AppUninstallFlow fail-closed state guards ([P1-2])", () => {
  test("a removal response completes only for the confirmed destroyed capsule in the same workspace", () => {
    const expected = { id: "cap_1", workspaceId: "ws_1" };
    expect(confirmsCapsuleRemoval({
      capsule: { ...expected, status: "destroyed" },
    }, expected)).toBe(true);
    expect(confirmsCapsuleRemoval({
      capsule: { ...expected, status: "uninstalled" },
    }, expected)).toBe(false);
    expect(confirmsCapsuleRemoval({
      capsule: { id: "cap_other", workspaceId: "ws_1", status: "destroyed" },
    }, expected)).toBe(false);
    expect(confirmsCapsuleRemoval({
      capsule: { id: "cap_1", workspaceId: "ws_other", status: "destroyed" },
    }, expected)).toBe(false);
    expect(confirmsCapsuleRemoval({ abandoned: true }, expected)).toBe(false);
  });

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

  test("AppUninstallFlow progressbar exposes an accessible stepProgress label", () => {
    const progressBar = flowSource.slice(
      flowSource.indexOf('class="ap-uninstall-steps"'),
      flowSource.indexOf('<span class="ap-uninstall-step ap-uninstall-step-active"'),
    );
    expect(progressBar).toContain('role="progressbar"');
    expect(progressBar).toContain('aria-label={t("app.uninstall.stepProgress", {');
    expect(progressBar).toContain("step: currentStep(),");
    expect(progressBar).toContain("total: 2,");
    expect(progressBar).toContain("aria-valuemin={1}");
    expect(progressBar).toContain("aria-valuemax={2}");
    expect(progressBar).toContain("aria-valuenow={currentStep()}");
    expect(en["app.uninstall.stepProgress"]).toContain("{step}");
    expect(en["app.uninstall.stepProgress"]).toContain("{total}");
    expect(ja["app.uninstall.stepProgress"]).toContain("{step}");
    expect(ja["app.uninstall.stepProgress"]).toContain("{total}");
  });

  test("refusedConnectionPlan branch renders blockedReason and prevents re-submitting uninstallConnectionRecovery when blocked", () => {
    const refusedStart = flowSource.indexOf("<Match when={refusedConnectionPlan()}>");
    const refusedEnd = flowSource.indexOf("<Match when={applyUnconfirmed()}>", refusedStart);
    expect(refusedStart).toBeGreaterThan(0);
    expect(refusedEnd).toBeGreaterThan(refusedStart);
    const refusedBranch = flowSource.slice(refusedStart, refusedEnd);
    expect(flowSource).toContain(
      'const connectionRecoveryBlocked = () =>\n    Boolean(props.blockedReason) && props.blockedReason !== t("app.review.loading");',
    );
    expect(refusedBranch).toContain("<Show when={props.blockedReason}>");
    expect(refusedBranch).toContain('data-testid="app-uninstall-blocked"');
    expect(refusedBranch).toContain("<Show when={!connectionRecoveryBlocked()}>");
    expect(refusedBranch).toContain(
      'props.uninstallConnectionRecovery?.(\n                  planId(),\n                  "refused",\n                  connectionRecoveryBlocked,\n                )',
    );
  });
});
