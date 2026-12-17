import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sourceDir = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (relativePath: string) =>
  readFileSync(resolve(sourceDir, relativePath), "utf8");

describe("Runs & RunGroup Wave 7A UX & resilience", () => {
  const runView = read("views/runs/RunView.tsx");
  const runApprovalPanel = read("views/runs/RunApprovalPanel.tsx");
  const decisionActions = read("views/runs/run-decision-actions.ts");
  const runDiagnostics = read("views/runs/RunDiagnosticsSection.tsx");
  const runGroupView = read("views/runs/RunGroupView.tsx");

  test("Item 6: RunView keys Inner by params.id, resets all actions, and aborts decision confirm dialogs", () => {
    const outer = runView.slice(
      runView.indexOf("export default function RunView()"),
      runView.indexOf("function isSucceededApplyRun"),
    );
    expect(outer).toContain("<Show when={params.id ?? \"\"} keyed>");
    expect(outer).toContain("<Inner session={session()} signal={lifetime.signal} />");

    // Reset effect resets every action and aborts pending confirmations.
    const resetBlock = runView.slice(
      runView.indexOf("// Reset per-run UI state"),
      runView.indexOf("const cancellable ="),
    );
    expect(resetBlock).toContain("decisionConfirmation()?.controller.abort();");
    expect(resetBlock).toContain("decisionActions()?.reset();");
    const decisionResetBlock = decisionActions.slice(
      decisionActions.indexOf("const reset = () => {"),
      decisionActions.indexOf("return {\n    approve,"),
    );
    expect(decisionResetBlock).toContain("deploy.reset();");
    expect(decisionResetBlock).toContain("recheckApply.reset();");
    expect(decisionResetBlock).toContain("retryPlan.reset();");
    expect(decisionResetBlock).toContain("restartFailedInitialPlan.reset();");
    expect(decisionResetBlock).toContain("approve.reset();");
    expect(decisionResetBlock).toContain("cancel.reset();");

    // Both confirmApprove and confirmCancel pass an AbortSignal tied to decisionConfirmation.
    const confirmBlock = runApprovalPanel.slice(
      runApprovalPanel.indexOf("const confirmApprove ="),
      runApprovalPanel.indexOf("const CostSummary = props.CostSummary;"),
    );
    const signalMatches = confirmBlock.match(/signal:\s*pending\.controller\.signal/gu) ?? [];
    expect(signalMatches.length).toBe(2);
    expect(confirmBlock).toContain("props.setDecisionConfirmation(pending)");
  });

  test("Item 3: RunView and RunGroupView use non-suspending readyOrUndefined reads for secondary resources", () => {
    expect(runView).toContain("readyOrUndefined(providerConnectionsForRun) ?? []");
    expect(runView).not.toContain("providerConnectionsForRun()");
    expect(runGroupView).toContain("readyOrUndefined(capsules) ?? []");
    expect(runGroupView).not.toContain("capsules.latest");
  });

  test("Item 7: RunView exposes failed-logs Retry, failed-plan getCapsule timeout recovery, and diagnostic.summary fallback", () => {
    // diagnosticDisplayText rejects whitespace-only strings and DiagnosticRow falls back to summary.
    expect(runDiagnostics).toContain("if (!value || value.trim().length === 0) return undefined;");
    expect(runDiagnostics).toContain("function diagnosticSummaryText(diagnostic: RunDiagnostic)");
    const diagnosticRow = runDiagnostics.slice(
      runDiagnostics.indexOf("function DiagnosticRow("),
      runDiagnostics.indexOf("export default function RunDiagnosticsSection("),
    );
    expect(diagnosticRow).toContain(
      "diagnosticDisplayText(diagnosticSummaryText(props.diagnostic)) ??",
    );

    // Failed logs card shows role="alert" and Retry calling refetchLogs().
    const logsErrorBlock = runView.slice(
      runView.indexOf("<Match when={logs.error && !logData()}>"),
      runView.indexOf("</Match>\n                    </Switch>"),
    );
    expect(logsErrorBlock).toContain('role="alert"');
    expect(logsErrorBlock).toContain("refetchLogs()");
    expect(logsErrorBlock).toContain('t("common.retry")');

    // Failed/cancelled/expired Plan with timed-out getCapsule surfaces run-capsule-retry + refetchCapsule().
    expect(runView).toContain("const failedPlanNeedsCapsuleRetry = createMemo(");
    const capsuleRetryBlock = runApprovalPanel.slice(
      runApprovalPanel.indexOf('data-testid="run-capsule-retry"'),
      runApprovalPanel.indexOf("<Show when={props.approve.error()}>"),
    );
    expect(capsuleRetryBlock).toContain('role="alert"');
    expect(capsuleRetryBlock).toContain("fetchFailedMessage(props.capsuleError(), t)");
    expect(capsuleRetryBlock).toContain("props.refetchCapsule()");
    expect(capsuleRetryBlock).toContain('t("common.retry")');
  });
});
