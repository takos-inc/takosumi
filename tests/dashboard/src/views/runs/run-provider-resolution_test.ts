import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const here = dirname(fileURLToPath(import.meta.url));
const runViewSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/runs/RunView.tsx"),
  "utf8",
);
const runDiagnosticsSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/runs/RunDiagnosticsSection.tsx"),
  "utf8",
);
const runExpertDetailsSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/runs/RunExpertDetails.tsx"),
  "utf8",
);
const completedRunLaunchSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/runs/run-completed-launch.ts"),
  "utf8",
);
const completedLaunchSectionSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/runs/RunCompletedLaunchSection.tsx"),
  "utf8",
);
const approvalPanelSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/runs/RunApprovalPanel.tsx"),
  "utf8",
);
const controlApiSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/lib/control-api.ts"),
  "utf8",
);
const runReadModelsSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/lib/run-source-read-models.ts"),
  "utf8",
);
const providerConnectionSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/lib/run-provider-connections.ts"),
  "utf8",
);
// The plan resource list and the cost panel are shared components RunView
// renders; their invariants are asserted where the code now lives.
const planResourceListSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/components/run/PlanResourceList.tsx"),
  "utf8",
);
const planResourcesSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/lib/run-plan-resources.ts"),
  "utf8",
);
const costSummarySource = readFileSync(
  resolve(here, "../../../../../dashboard/src/components/run/CostSummary.tsx"),
  "utf8",
);
const runCostSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/lib/run-cost.ts"),
  "utf8",
);

describe("Run review ProviderConnection evidence", () => {
  test("keeps public provider resolution fields on the dashboard Run shape", () => {
    expect(controlApiSource).toContain(
      "ProviderResolution as ContractProviderResolution",
    );
    expect(runReadModelsSource).toContain(
      "readonly providerResolutions?: readonly ProviderResolution[]",
    );
    expect(runReadModelsSource).toContain(
      "readonly runEnvironmentEvidenceDigest?: string",
    );
    expect(runReadModelsSource).toContain("readonly redactionProfileId?: string");
  });

  test("keeps ProviderConnection evidence available but folded behind review details", () => {
    expect(runViewSource).toContain("ProviderResolutionTable");
    expect(runViewSource).toContain("providerResolutionRows(runLatest()");
    expect(runViewSource).toContain("providerRowsNeedingAttention");
    expect(runViewSource).toContain("providerResolutionNeedsAttention");
    expect(runViewSource).toContain('t("run.connections.reviewTitle")');
    expect(runViewSource).toContain(
      "<Show when={providerRowsNeedingAttention().length > 0}>",
    );
    expect(runViewSource).toContain("rows={providerRowsNeedingAttention()}");
    expect(runViewSource).toContain("listProviderConnections");
    expect(runViewSource).toContain("providerConnectionsForRun");
    expect(providerConnectionSource).toContain("providerConnectionDisplayName");
    expect(providerConnectionSource).toContain(
      "readableProviderSourceLabel(connection.providerSource)",
    );
    expect(runViewSource + runExpertDetailsSource).not.toContain("managedProvider");
    expect(en["run.details.title"]).toBe("Reference info");
    expect(ja["run.details.title"]).toBe("参照情報");
    expect(en["run.connections.reviewTitle"]).toBe(
      "Connected account review needed",
    );
    expect(ja["run.connections.reviewTitle"]).toBe(
      "接続済みアカウントの確認が必要です",
    );
    expect(en).not.toHaveProperty("run.connections.ownership");
    expect(ja).not.toHaveProperty("run.connections.ownership");
    expect(runViewSource + runExpertDetailsSource).not.toContain('t("run.connections.ownership")');
    expect(runViewSource + runExpertDetailsSource).not.toContain("conn.ownership.takosProvided");
  });

  test("shows public plan resources as the reviewable resource list", () => {
    expect(runReadModelsSource).toContain(
      "readonly planResources?: readonly RunPlanResource[]",
    );
    expect(runViewSource).toContain(
      'const PlanResourceList = lazy(routeModule(() => import("../../components/run/PlanResourceList.tsx"), loadRunReviewMessages));',
    );
    expect(runViewSource).toContain("runLatest()?.planResources ?? []");
    expect(runViewSource).toContain(
      "<PlanResourceList resources={planResources()} />",
    );
    expect(planResourceListSource).toContain("PLAN_RESOURCE_REVIEW_LIMIT");
    expect(planResourceListSource).toContain("planResourceDisplayLabel");
    expect(planResourceListSource).toContain("planResourceActionLabel");
    expect(planResourceListSource).toContain('t("run.resources.title")');
    // A resource's own name and scope are shown as they are, not folded away.
    expect(planResourceListSource).toContain("planResourceName(resource)");
    expect(planResourceListSource).not.toContain("<details");
    expect(planResourcesSource).toContain(
      "export const PLAN_RESOURCE_REVIEW_LIMIT = 25;",
    );
    // The per-resource change list is surfaced by default (right after the
    // change-count strip), NOT buried inside the folded "Reference info"
    // expert details. It must appear before that expert-details summary.
    expect(runViewSource.indexOf("<PlanResourceList")).toBeLessThan(
      runViewSource.indexOf('{t("run.details.title")}'),
    );
    expect(en["run.resources.title"]).toBe("Planned changes");
    expect(ja["run.resources.title"]).toBe("変更予定");
    expect(en["run.resources.kicker"]).toBe("Review");
    expect(ja["run.resources.kicker"]).toBe("確認");

    for (const source of [runViewSource, planResourceListSource]) {
      expect(source).not.toContain("change.before");
      expect(source).not.toContain("change.after");
    }
  });

  test("keeps run identifiers and raw audit detail nested under support details", () => {
    expect(runViewSource).toContain("<RunExpertDetails");
    expect(runExpertDetailsSource).toContain("supportDetailItems");
    expect(runExpertDetailsSource).toContain("debugDetailItems");
    expect(runExpertDetailsSource).toContain('t("run.details.debug")');
    expect(runExpertDetailsSource).toContain('t("run.audit.detail")');
    expect(runExpertDetailsSource.indexOf("debugDetailItems")).toBeGreaterThan(
      runExpertDetailsSource.indexOf("supportDetailItems"),
    );
    expect(
      runExpertDetailsSource.indexOf('label: t("run.details.runId")'),
    ).toBeGreaterThan(runExpertDetailsSource.indexOf("debugDetailItems"));
    expect(
      runExpertDetailsSource.indexOf('<summary>{t("run.audit.detail")}</summary>'),
    ).toBeLessThan(
      runExpertDetailsSource.indexOf('<pre class="wa-pre">{value()}</pre>'),
    );
    expect(en["run.details.debug"]).toBe("Identifiers");
    expect(ja["run.details.debug"]).toBe("識別情報");
    expect(en["run.audit.detail"]).toBe("Record detail");
    expect(ja["run.audit.detail"]).toBe("記録の詳細");
  });

  test("does not render an empty diagnostics card on normal run reviews", () => {
    expect(runViewSource).toContain("const diagnosticRows = createMemo");
    expect(runViewSource).toContain("const showDiagnosticsPanel = createMemo");
    expect(runViewSource).toContain("<Show when={showDiagnosticsPanel()}>");
    expect(runDiagnosticsSource).toContain('t("run.diagnostics.failed")');
    expect(runViewSource + runDiagnosticsSource).not.toContain(
      'fallback={\\n                          <ul class="wa-diags">',
    );
    expect(runViewSource + runDiagnosticsSource).not.toContain(
      '<p class="muted">{t("run.diagnostics.empty")}</p>',
    );
    expect(en["run.diagnostics.failed"]).toContain("Open details");
    expect(ja["run.diagnostics.failed"]).toContain("詳細");
  });

  test("does not infer host extension behavior from error-code prefixes", () => {
    for (const source of [runViewSource, costSummarySource, runCostSource]) {
      expect(source).not.toContain("isBillingActionRequiredRun");
      expect(source).not.toContain('startsWith("billing_")');
      expect(source).not.toContain("billingActionRequired");
    }
    // The blocked gate reads only the structured `blocked` decision.
    expect(costSummarySource).toContain("cost()?.blocked === true");
    expect(runViewSource).toContain(
      'return read?.status === "loaded" && read.cost.blocked;',
    );
    expect(costSummarySource).toContain('"billing.commercial.v1"');
  });

  test("shows unrated showback without presenting it as a free zero estimate", () => {
    expect(controlApiSource).toContain(
      'readonly ratingStatus: "not_applicable" | "rated" | "unrated"',
    );
    expect(runCostSource).toContain('cost.ratingStatus === "unrated"');
    expect(costSummarySource).toContain('t("run.cost.unrated")');
    expect(en["run.cost.unrated"]).toContain("estimate");
    expect(ja["run.cost.unrated"]).toContain("見積額");
    expect(en["run.cost.unrated"]).not.toContain("no price policy");
    expect(ja["run.cost.unrated"]).not.toContain("未設定");
    expect(costSummarySource).toContain("formatRunCostReason(reason)");
  });

  test("shows a failed cost read as an unknown cost instead of hiding it", () => {
    // The read keeps failure as its own state (never `undefined` = "no cost")
    // and the summary renders an explicit unavailable line for it.
    expect(runViewSource).toMatch(/readRunCost\(\(\) => getRunCostInfo\(/u);
    expect(runViewSource).toContain("runCostDisplayState(read)");
    expect(approvalPanelSource).toContain("<CostSummary state={state()} preserveReview={props.preserveReview} />");
    expect(runViewSource).toContain("preserveReview={Boolean(appHandoff())}");
    expect(runViewSource).not.toContain("hasCostToShow");
    expect(runCostSource).toContain('return { status: "unavailable" };');
    expect(costSummarySource).toContain('t("run.cost.unavailable")');
  });

  test("classifies stale connected-account verification failures as a re-review action", () => {
    expect(runViewSource).toContain("function accessIssueForRun");
    expect(runViewSource).toContain("diagnostic.code");
    expect(runViewSource).toContain('"provider_connection_not_ready"');
    expect(runViewSource).not.toContain("accessIssueFromText");
    expect(runViewSource).not.toContain("credential_mint_failed");
    expect(runViewSource).not.toContain("pending (not verified)");
    expect(runViewSource).toContain(
      't("run.summary.connectionVerificationRequired")',
    );
    expect(runViewSource).toContain(
      't("run.summary.connectionVerificationHint")',
    );
    expect(runDiagnosticsSource).toContain(
      't("run.diagnostics.connectionVerificationRequired")',
    );
    expect(runDiagnosticsSource).toContain(
      't("run.diagnostics.connectionVerificationShort")',
    );
    expect(runDiagnosticsSource).toContain(
      't("run.diagnostics.connectionVerificationDetail")',
    );
    expect(runViewSource).toContain("connectionVerificationRequired()");
    expect(en["run.summary.connectionVerificationRequired"]).toContain(
      "Connected account",
    );
    expect(ja["run.summary.connectionVerificationRequired"]).toContain(
      "接続済みアカウント",
    );
    expect(en["run.diagnostics.connectionVerificationDetail"]).toContain(
      "Review the changes again",
    );
    expect(ja["run.diagnostics.connectionVerificationDetail"]).toContain(
      "もう一度変更を確認",
    );
  });

  test("classifies the other credential access failures without raw provider errors", () => {
    expect(runViewSource).toContain('"provider_connection_setup_required"');
    expect(runViewSource).toContain('"provider_connection_changed"');
    expect(runViewSource).toContain('"credential_service_unavailable"');
    expect(runViewSource).not.toContain("resolved_bindings_changed");
    expect(runViewSource).not.toContain("connection vault is not configured");
    expect(runViewSource).toContain('t("run.summary.connectionSetupRequired")');
    expect(runViewSource).toContain('t("run.summary.connectionChanged")');
    expect(runViewSource).toContain('t("run.summary.credentialServiceIssue")');
    expect(runDiagnosticsSource).toContain(
      't("run.diagnostics.connectionSetupRequired")',
    );
    expect(runDiagnosticsSource).toContain('t("run.diagnostics.connectionChanged")');
    expect(runDiagnosticsSource).toContain(
      't("run.diagnostics.credentialServiceIssue")',
    );
    expect(en["run.summary.connectionSetupRequired"]).toContain(
      "Connected account setup",
    );
    expect(ja["run.summary.connectionSetupRequired"]).toContain(
      "接続済みアカウント",
    );
    expect(en["run.summary.credentialServiceIssue"]).toContain(
      "Access preparation",
    );
    expect(ja["run.summary.credentialServiceIssue"]).toContain("アクセス準備");
  });

  test("redacts secret-shaped values before rendering run diagnostics", () => {
    expect(runDiagnosticsSource).toContain("function diagnosticDisplayText");
    expect(runDiagnosticsSource).toContain(
      'import { redactString } from "takosumi-contract/redaction"',
    );
    expect(runDiagnosticsSource).toContain("const redacted = redactString(value)");
    expect(runDiagnosticsSource).toContain(
      "diagnosticDisplayText(props.diagnostic.message)",
    );
    expect(runDiagnosticsSource).toContain(
      "diagnosticDisplayText(props.diagnostic.detail)",
    );
    expect(runViewSource + runDiagnosticsSource).not.toContain(
      '<span class="wa-diag-msg">{props.diagnostic.message}</span>',
    );
    expect(runViewSource + runDiagnosticsSource).not.toContain(
      '<pre class="wa-pre">{props.diagnostic.detail}</pre>',
    );
  });

  test("keeps the copy explicit that private values are not displayed", () => {
    expect(en["run.connections.reviewBody"].toLowerCase()).toContain(
      "private values are not shown",
    );
    expect(en["run.connections.reviewBody"]).not.toContain(
      "will use these provider connections",
    );
    expect(ja["run.connections.reviewBody"]).toContain(
      "非公開の値は表示しません",
    );
  });

  test("gates commercial recovery behind the generic capability surface", () => {
    expect(costSummarySource).toContain("hasPlatformExtensionCapability");
    expect(costSummarySource).toContain('"billing.commercial.v1"');
    expect(costSummarySource).toContain("const readOnly = () => billingReadOnly()");
    expect(costSummarySource).toContain('<Show when={!readOnly()}>');
    expect(costSummarySource).toContain('href="/account/billing"');
    expect(costSummarySource).not.toContain('href="/settings/billing"');
    expect(costSummarySource).not.toContain('href="/billing"');
    expect(runViewSource).not.toContain('href="/billing"');
    expect(costSummarySource).toContain('"run.cost.billingCta"');
    expect(costSummarySource).toContain('"run.cost.operatorHelp"');
    expect(en["run.cost.billingCta"]).toContain("billing");
    expect(en["run.cost.operatorHelp"]).not.toContain("workspace");
    expect(en["run.cost.operatorHelp"]).toContain("owner");
    expect(ja["run.cost.billingCta"]).toContain("お支払い");
    expect(ja["run.cost.operatorHelp"]).toContain("所有者");
  });

  test("keeps launch URLs Interface-owned instead of inferring them from run state or outputs", () => {
    const launchSources = runViewSource + completedRunLaunchSource + completedLaunchSectionSource;
    expect(launchSources).not.toContain("listDeployments");
    expect(completedLaunchSectionSource).toContain("listCapsuleActivity");
    expect(launchSources).not.toContain("launchUrlFromDeployment");
    expect(completedRunLaunchSource).toContain("listAuthorizedUiSurfaces");
    expect(launchSources).not.toContain("refreshSession");
    expect(completedRunLaunchSource).toContain("capsuleId: id");
    expect(runViewSource).toContain("completedRunLaunchUrl");
    expect(completedRunLaunchSource).toContain(
      "Runtime launch surfaces are Interface-owned",
    );
    expect(launchSources).not.toContain("publicUrlFromOutputs");
    expect(completedRunLaunchSource).toContain("completedRunUiSurfaces.error");
    expect(runViewSource).toContain("<Show when={completedRunLaunchNotice() || reloadingLaunchSurfaces()}>");
    expect(runViewSource).toContain('t("apps.openApp")');
    expect(runViewSource).toContain('target="_blank"');
    expect(runViewSource).toContain('rel="noreferrer noopener"');
    expect(runViewSource.indexOf('t("apps.openApp")')).toBeLessThan(
      runViewSource.indexOf(
        "{appReturnLabel()}",
        runViewSource.indexOf('t("apps.openApp")'),
      ),
    );
  });

  test("waits for release activation before presenting a successful apply as ready", () => {
    expect(completedLaunchSectionSource).toContain("stateVersionReadinessAfterApply");
    expect(completedLaunchSectionSource).toContain("completedRunStateVersion");
    expect(completedLaunchSectionSource).toContain("completedRunReadiness");
    expect(runViewSource).toContain('readiness === "activation_pending"');
    expect(runViewSource).toContain('readiness === "activation_failed"');
    expect(runViewSource).toContain('readiness === "unavailable"');
    expect(completedLaunchSectionSource).toContain("readyOrUndefined(stateVersions)");
    expect(completedLaunchSectionSource).toContain("activity.latest");
    expect(completedLaunchSectionSource).not.toContain("stateVersions()");
    expect(completedLaunchSectionSource).toContain("stateVersions.error || activity.error");
    expect(completedLaunchSectionSource).not.toContain("activity.error ? []");
    expect(completedLaunchSectionSource).not.toContain("return [];");
    expect(runViewSource).toContain('t("run.summary.readinessUnavailable")');
    expect(runViewSource).toContain('text: t("run.summary.activationFailed")');
    expect(completedLaunchSectionSource).toMatch(
      /if \(\s*readiness === "ready" \|\|\s*readiness === "activation_failed" \|\|\s*readiness === "historical"\s*\) \{\s*return;\s*\}/u,
    );
    expect(completedLaunchSectionSource).toContain("refetchStateVersions()");
    expect(completedLaunchSectionSource).toContain("refetchActivity()");
    expect(completedLaunchSectionSource).toContain("readAppliedRunStateVersion");
    expect(completedLaunchSectionSource).toContain("committedStateVersionIdForApply(r)");
    expect(completedLaunchSectionSource).not.toContain("listStateVersions(");
    expect(completedLaunchSectionSource).toMatch(
      /activity\.loading \|\| !completedRunStateVersion\(\)\s*\?\s*undefined\s*:\s*refetchActivity\(\)/u,
    );
    expect(runViewSource).toContain('t("run.summary.activationPending")');
    expect(runViewSource).toContain('t("run.summary.activationFailed")');
    expect(en["run.summary.activationPending"]).toContain("screen ready");
    expect(ja["run.summary.activationPending"]).toContain("画面を準備");
    expect(en["run.summary.activationFailed"]).toContain("failed");
    expect(ja["run.summary.activationFailed"]).toContain("失敗");
    expect(en["run.summary.readinessUnavailable"]).toContain("couldn't be checked");
    expect(ja["run.summary.readinessUnavailable"]).toContain("確認できません");
  });
});
