import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DASHBOARD = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (rel: string) => readFileSync(resolve(DASHBOARD, rel), "utf8");

describe("Track 1B: needs-attention UX, 1-click recovery, notifications, and Japanese copy", () => {
  test("AppAttentionSection shows healthy reassurance, dismissible plan button, draft discard, drift_detected, and non-owner connection guidance", () => {
    const src = read("views/app/AppAttentionSection.tsx");
    expect(src).toContain('t("app.problem.healthyStillRunning")');
    expect(src).toContain('t("app.problem.dismissPlan")');
    expect(src).toContain('t("app.problem.discardDraft")');
    expect(src).toContain('problem().code === "drift_detected"');
    expect(src).toContain("props.canFixConnection === false");
    expect(src).toContain('t("app.problem.connectionOwnerOnly")');
  });

  test("AppManagePage wires dismissCapsulePlan, discard draft, canFixConnection, and return URL on scheduled-uninstall /connections link", () => {
    const src = read("views/app/AppManagePage.tsx");
    expect(src).toContain("dismissCapsulePlan(");
    expect(src).toContain("canFixConnection={isOwner()}");
    expect(src).toContain("uninstallConnectionsHref");
    expect(src).toContain("dismissPlan:");
    expect(src).toContain("discardDraft:");
  });

  test("AppListView routes needs_attention tiles to /apps/:id#attention instead of opening external URL directly", () => {
    const src = read("views/apps/AppListView.tsx");
    expect(src).toContain('props.app.state === "needs_attention"');
    expect(src).toContain('appPageHref(props.app.id, "attention")');
    expect(src).toContain("syncLiveNeedsAttentionAppsCount");
  });

  test("NotificationsView clears red 要対応 badge on acknowledged rows", () => {
    const src = read("views/notifications/NotificationsView.tsx");
    expect(src).toContain("isNotificationAcknowledged(");
    expect(src).toContain("readAcknowledgedAt()");
  });

  test("TopBar bell badge reads live attention count while preserving PR #1433 steady shell layout", () => {
    const src = read("views/account/components/shell/TopBar.tsx");
    expect(src).toContain("liveAttentionBadgeCount");
    // Steady shell chrome: bell & profile remain in header without introducing workspace selectors or jitter.
    expect(src).toContain('href="/notifications"');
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
    const ja = read("i18n/ja.ts");
    expect(ja).not.toContain("ヴァージョン");
    expect(ja).toContain("アプリは稼働中です（このまま開けます）");
    expect(ja).toContain("この確認を取り下げる");
    expect(ja).toContain("下書きを破棄");
    expect(ja).toContain("再接続");
  });
});
