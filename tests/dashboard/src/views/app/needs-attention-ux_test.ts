import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";
import { runFailureShowsHealthyStillRunning } from "../../../../../dashboard/src/lib/run-errors.ts";
import { parseHttpsVerificationUrl } from "../../../../../dashboard/src/lib/connection-oauth-popup.ts";
import {
  attentionBannerRendersPrimaryAction,
  connectionRecoveryCopy,
  consolidateAttentionProblems,
} from "../../../../../dashboard/src/views/app/app-attention-problems.ts";

const DASHBOARD = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (rel: string) => readFileSync(resolve(DASHBOARD, rel), "utf8");

describe("Track 1B: needs-attention UX, 1-click recovery, notifications, and Japanese copy", () => {
  test("[P0-1] runFailureShowsHealthyStillRunning allows only read-only plans on healthy running apps and never masks mutation or red-line failures", () => {
    const healthyApp = {
      status: "active",
      currentStateVersionId: "sv_1",
      currentStateGeneration: 1,
    };
    // Read-only runs on healthy applied app show calm reassurance.
    expect(runFailureShowsHealthyStillRunning({ type: "plan", status: "failed", errorCode: "plan_failed" }, healthyApp)).toBe(true);
    expect(runFailureShowsHealthyStillRunning({ type: "destroy_plan", status: "failed", errorCode: "plan_failed" }, healthyApp)).toBe(true);
    expect(runFailureShowsHealthyStillRunning({ type: "drift_check", status: "failed", errorCode: "plan_failed" }, healthyApp)).toBe(true);

    // Mutating runs NEVER claim the app is healthy and still running.
    for (const type of ["apply", "destroy_apply", "restore"] as const) {
      expect(
        runFailureShowsHealthyStillRunning({ type, status: "failed", errorCode: "apply_failed" }, healthyApp),
        type,
      ).toBe(false);
    }

    // Honesty red-line error codes NEVER claim healthy running even on plan runs.
    for (const errorCode of [
      "runner_mutation_indeterminate",
      "runtime_safety_mismatch",
      "uninstall_state_mismatch",
      "apply_output_projection_failed",
      "capsule_lifecycle_action_failed",
    ] as const) {
      expect(
        runFailureShowsHealthyStillRunning({ type: "plan", status: "failed", errorCode }, healthyApp),
        errorCode,
      ).toBe(false);
    }

    // Disabled / errored / uninstalled / destroyed / unapplied apps NEVER claim healthy running.
    for (const status of ["error", "uninstalled", "destroyed", "disabled"] as const) {
      expect(
        runFailureShowsHealthyStillRunning(
          { type: "plan", status: "failed", errorCode: "plan_failed" },
          { ...healthyApp, status },
        ),
        status,
      ).toBe(false);
    }
    expect(
      runFailureShowsHealthyStillRunning(
        { type: "plan", status: "failed", errorCode: "plan_failed" },
        { status: "pending", currentStateGeneration: 0 },
      ),
    ).toBe(false);

    // Scheduled/destroying uninstall + failed destroy_plan NEVER claims healthy running.
    for (const phase of ["scheduled", "destroying"] as const) {
      expect(
        runFailureShowsHealthyStillRunning(
          { type: "destroy_plan", status: "failed", errorCode: "plan_failed" },
          { ...healthyApp, uninstall: { phase } },
        ),
        phase,
      ).toBe(false);
    }

    // RunView delegates directly to runFailureShowsHealthyStillRunning.
    const runSrc = read("views/runs/RunView.tsx");
    expect(runSrc).toContain("runFailureShowsHealthyStillRunning(r, inst)");
  });

  test("[P0-2b & P0-2c] ConnectionsTab validates Direct Login verificationUrl strictly, handles timeout as error, and closes popup cleanly", () => {
    // Strict HTTPS validation with no embedded credentials.
    expect(parseHttpsVerificationUrl("https://host.example/device/verify?code=ABCD")).toBe(
      "https://host.example/device/verify?code=ABCD",
    );
    for (const bad of [
      "javascript:alert(1)",
      "http://host.example/device/verify",
      "data:text/html,<script>alert(1)</script>",
      "https://user:pass@host.example/device/verify",
      "https://user@host.example/device/verify",
      "not-a-url",
      "",
    ]) {
      expect(parseHttpsVerificationUrl(bad), bad).toBeUndefined();
    }

    const tabSrc = read("views/workspace/tabs/ConnectionsTab.tsx");
    const rowDetailsSrc = read("views/workspace/connections/ConnectionRowDetails.tsx");
    const rowActionsSrc = read("views/workspace/connections/connection-row-actions.ts");
    const popupSrc = read("lib/connection-oauth-popup.ts");
    // Validates verificationUrl before popup navigation and uses validated URL on fallback button.
    expect(popupSrc).toContain("const safeVerificationUrl = parseHttpsVerificationUrl(started.verificationUrl);");
    expect(popupSrc).toContain("navigateDirectLoginPopup(popup, safeVerificationUrl);");
    expect(rowDetailsSrc).toContain("href={pending().verificationUrl}");
    expect(rowDetailsSrc).not.toContain("href={pending().started.verificationUrl}");
    expect(tabSrc).not.toContain("href={pending().started.verificationUrl}");
    // Polling timeout fails closed instead of falling through to the green success toast.
    expect(popupSrc).toContain("let approved = false;");
    expect(popupSrc).toContain("if (!approved) {");
    // Popup is tracked and closed in cancelReconnect and finally.
    expect(tabSrc).toContain("closeReconnectPopup();");
    expect(tabSrc).toContain("if (openedPopup && !openedPopup.closed)");
  });
  test("AppAttentionSection shows healthy reassurance, dismissible plan button, draft discard, drift_detected, and non-owner connection guidance", () => {
    const src = read("views/app/AppAttentionSection.tsx");
    expect(src).toContain('t("app.problem.healthyStillRunning")');
    expect(src).toContain('t("app.problem.dismissPlan")');
    expect(src).toContain('t("app.problem.discardDraft")');
    expect(src).toContain('problem().code === "drift_detected"');
    expect(src).toContain("props.canFixConnection === false");
    expect(src).toContain('t("app.problem.connectionOwnerOnly")');
    expect(src).toContain("connectionRecoveryCopy(problem().connectionStatus)");
  });

  test("connection recovery distinguishes saved-reference loss from live connection states", () => {
    expect(connectionRecoveryCopy("missing")).toMatchObject({
      title: "app.problem.connectionMissingTitle", action: "app.action.chooseConnection",
    });
    for (const status of ["expired", "revoked", "error", "pending"] as const) {
      const copy = connectionRecoveryCopy(status);
      expect(copy.title).toBe(`app.problem.connection${status[0]!.toUpperCase()}${status.slice(1)}Title`);
      expect(copy.hint).toBe(`app.problem.connection${status[0]!.toUpperCase()}${status.slice(1)}Hint`);
      expect(copy.action).toBe("app.action.fixConnection");
    }
    expect(connectionRecoveryCopy(undefined)).toMatchObject({
      title: "app.problem.connection", hint: "app.problem.connectionHint",
    });
    expect(ja["apps.state.reconnect"]).toBe("クラウド接続を確認");
    expect(ja["app.problem.connectionMissingHint"]).not.toContain("再接続すると");
  });

  test("AppManageWorkspace wires dismissCapsulePlan (owner-gated), discard draft, canFixConnection, and return URL on scheduled-uninstall /connections link", () => {
    const src = read("views/app/AppManageWorkspace.tsx");
    expect(src).toContain("dismissCapsulePlan(");
    expect(src).toContain("canFixConnection={isOwner()}");
    expect(src).toContain("if (!isOwner()) return;");
    expect(src).toContain("if (!forApp || !isOwner() || dismissBusy()) return;");
    expect(src).toContain("uninstallConnectionsHref");
    expect(src).toContain("dismissPlan:");
    expect(src).toContain("discardDraft:");
  });

  test("app connection settings offer a checked replacement or a read-only candidate refresh", () => {
    const src = read("views/app/AppSettingsSection.tsx");
    expect(src).toContain("isProviderConnectionCandidate(connection)");
    expect(src).toContain("const hasUnavailableBinding = () => !props.member && showConnectionControls()");
    expect(src).toContain('data-testid="app-connection-recovery-actions"');
    expect(src).toContain("onClick={props.onConnectionsChanged}");
    expect(src).toContain('href="/connections" target="_blank"');
    expect(src).toContain("props.onReview(create)");
  });

  test("AppListView routes needs_attention tiles to /apps/:id#attention and only overwrites live count on complete page 1", () => {
    const src = read("views/apps/AppListView.tsx");
    expect(src).toContain('props.app.state === "needs_attention"');
    expect(src).toContain('appPageHref(props.app.id, "attention")');
    expect(src).toContain("firstPage()?.nextCursor");
    expect(src).toContain("syncLiveNeedsAttentionAppsCount");
  });

  test("NotificationsView clears red 要対応 badge on acknowledged rows", () => {
    const src = read("views/notifications/NotificationsView.tsx");
    expect(src).toContain("isNotificationAcknowledged(");
    expect(src).toContain("readAcknowledgedAt()");
  });

  test("the account menu reads live attention count without adding a bell to the steady shell", () => {
    const triggerSrc = read("views/account/components/auth/UserMenu.tsx");
    const popoverSrc = read("views/account/components/auth/UserMenuPopover.tsx");
    expect(triggerSrc).toContain('import("./UserMenuPopover.tsx")');
    expect(popoverSrc).toContain("liveAttentionBadgeCount");
    const topBar = read("views/account/components/shell/TopBar.tsx");
    expect(topBar).not.toContain('href="/notifications"');
    expect(popoverSrc).toContain('href="/notifications"');
  });

  test("InstallExecution and RunView show healthy reassurance for failed review runs on running apps", () => {
    const installSrc = read("views/new/InstallExecution.tsx");
    const runSrc = read("views/runs/RunView.tsx");
    expect(installSrc).toContain('t("app.problem.healthyStillRunning")');
    expect(installSrc).toContain("{discardButton()}");
    expect(runSrc).toContain('t("app.problem.healthyStillRunning")');
    expect(runSrc).toContain("capsuleLatest()");
  });

  test("Japanese dictionary always uses バージョン and never ヴァージョン", () => {
    const allJa = Object.values(ja).join("\n");
    expect(allJa).not.toContain("ヴァージョン");
    expect(allJa).toContain("バージョン");
    expect(allJa).toContain("アプリは稼働中です（このまま開けます）");
    expect(allJa).toContain("この確認を取り下げる");
    expect(allJa).toContain("下書きを破棄");
    expect(allJa).toContain("再接続");
  });

  test("consolidateAttentionProblems never stacks connection_unavailable with generic capsule_error or duplicates connections", () => {
    const consolidated = consolidateAttentionProblems(
      [
        { code: "capsule_error", severity: "error" },
        { code: "connection_unavailable", severity: "error", connectionId: "pc_1", connectionStatus: "missing" },
        { code: "connection_unavailable", severity: "error", connectionId: "pc_2", connectionStatus: "expired" },
        { code: "drift_detected", severity: "warning" },
      ],
      undefined,
      false,
    );
    expect(consolidated.map((p) => p.code)).toEqual(["connection_unavailable", "drift_detected"]);
    expect(consolidated[0]?.connectionId).toBe("pc_1");

    // When a specific run failure exists, generic capsule_error is suppressed too.
    const withRunFailed = consolidateAttentionProblems(
      [
        { code: "capsule_error", severity: "error" },
        { code: "run_failed", severity: "error", runId: "run_1", runType: "plan" },
      ],
      undefined,
      false,
    );
    expect(withRunFailed.map((p) => p.code)).toEqual(["run_failed"]);

    // [P1-1] Warning-severity optional alias before error-severity required connection MUST keep the error.
    const prioritized = consolidateAttentionProblems(
      [
        { code: "connection_unavailable", severity: "warning", connectionId: "pc_optional", connectionStatus: "expired" },
        { code: "connection_unavailable", severity: "error", connectionId: "pc_required", connectionStatus: "missing" },
      ],
      undefined,
      false,
    );
    expect(prioritized).toHaveLength(1);
    expect(prioritized[0]?.severity).toBe("error");
    expect(prioritized[0]?.connectionId).toBe("pc_required");

    // [P1-1] Scheduled uninstall filters only uninstall-owned codes and keeps blocking policy_blocked visible.
    const scheduledWithPolicy = consolidateAttentionProblems(
      [
        { code: "uninstall_scheduled", severity: "warning" },
        { code: "policy_blocked", severity: "error", runId: "run_policy_1" },
      ],
      undefined,
      false,
    );
    expect(scheduledWithPolicy.map((p) => p.code)).toEqual(["policy_blocked"]);

    // [P1-1] When uninstall card suppresses connection_unavailable (non-scheduled uninstall failure +
    // expired required connection), attentionBannerRendersPrimaryAction MUST return false so the header
    // keeps the sole "Check connection" recovery CTA visible.
    const nonScheduledFailedUninstallWithBrokenConnection = {
      primaryAction: "fix_connection" as const,
      uninstall: { mode: "scheduled" as const, graceDays: 7, impact: { usedBy: [] } },
      latestRun: { id: "run_destroy_1", type: "destroy_apply" as const, status: "failed" as const, createdAt: "2026-12-01T00:00:00Z" },
      problems: [
        { code: "run_failed" as const, severity: "error" as const, runId: "run_destroy_1", runType: "destroy_apply" as const },
        { code: "connection_unavailable" as const, severity: "error" as const, connectionId: "pc_req", connectionStatus: "expired" as const },
      ],
    };
    expect(
      attentionBannerRendersPrimaryAction(nonScheduledFailedUninstallWithBrokenConnection, {
        canUninstall: true,
        canFixConnection: true,
      }),
    ).toBe(false);

    // Same non-scheduled uninstall failure with primaryAction === "retry" and broken connection also
    // keeps the header CTA because the uninstall card hides Retry while connectionNotice is active.
    expect(
      attentionBannerRendersPrimaryAction(
        { ...nonScheduledFailedUninstallWithBrokenConnection, primaryAction: "retry" },
        { canUninstall: true, canFixConnection: true },
      ),
    ).toBe(false);

    // Without a broken connection, the uninstall card renders Retry directly so header does not duplicate it.
    expect(
      attentionBannerRendersPrimaryAction(
        {
          ...nonScheduledFailedUninstallWithBrokenConnection,
          primaryAction: "retry",
          problems: [
            { code: "run_failed", severity: "error", runId: "run_destroy_1", runType: "destroy_apply" },
          ],
        },
        { canUninstall: true, canFixConnection: true },
      ),
    ).toBe(true);

    // Normal broken connection (no uninstall card) is owned directly by the calm banner for owners.
    expect(
      attentionBannerRendersPrimaryAction(
        {
          primaryAction: "fix_connection",
          uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
          problems: [
            { code: "connection_unavailable", severity: "error", connectionId: "pc_req", connectionStatus: "missing" },
          ],
        },
        { canUninstall: true, canFixConnection: true },
      ),
    ).toBe(true);
  });
});
