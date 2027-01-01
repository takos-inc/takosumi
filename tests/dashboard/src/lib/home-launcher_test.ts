import { describe, expect, test } from "bun:test";
import type { AppState } from "../../../../dashboard/src/lib/app-page.ts";
import {
  homeAttention,
  homeSummaryAttention,
  homeAppManagementOnly,
  homeAppOpens,
  homeAppWaiting,
  sortHomeApps,
} from "../../../../dashboard/src/lib/home-launcher.ts";

interface Row {
  readonly name: string;
  readonly state: AppState;
  readonly surfaces: readonly { readonly url: string }[];
}

const screen = [{ url: "https://app.example.test/" }];
const row = (name: string, state: AppState, withScreen = false): Row => ({
  name,
  state,
  surfaces: withScreen ? screen : [],
});

describe("Home launcher tiles", () => {
  test("management-only is shown only for a complete empty registration on a ready app", () => {
    expect(homeAppManagementOnly({ state: "ready", primaryAction: "view_resources", role: "owner", registeredScreenCount: 0, screenReadComplete: true })).toBe(true);
    expect(homeAppManagementOnly({ state: "ready", primaryAction: "view_resources", role: "member", registeredScreenCount: 0, screenReadComplete: true })).toBe(false);
    expect(homeAppManagementOnly({ state: "ready", primaryAction: "view_resources", role: "owner", registeredScreenCount: 1, screenReadComplete: true })).toBe(false);
    expect(homeAppManagementOnly({ state: "ready", primaryAction: "view_resources", role: "owner", registeredScreenCount: 0, screenReadComplete: false })).toBe(false);
    expect(homeAppManagementOnly({ state: "ready", primaryAction: "open", role: "owner", registeredScreenCount: 0, screenReadComplete: true })).toBe(false);
    expect(homeAppManagementOnly({ state: "ready", role: "owner", registeredScreenCount: 0, screenReadComplete: true })).toBe(false);
    expect(homeAppManagementOnly({ state: "update_available", primaryAction: "view_resources", role: "owner", registeredScreenCount: 0, screenReadComplete: true })).toBe(false);
    expect(homeAppManagementOnly({ state: "needs_attention", primaryAction: "view_resources", role: "owner", registeredScreenCount: 0, screenReadComplete: true })).toBe(false);
  });

  test("a complete Home summary labels known repairs without a detail fetch or launch grant", () => {
    for (const [primaryAction, attention] of [
      ["review", "review"], ["fix_connection", "connection"], ["fix_interface_link", "link"],
      ["retry_screen", "screen"], ["cancel_uninstall", "removal"],
      ["uninstall_now", "removal"],
    ] as const) {
      expect(homeSummaryAttention({ state: "needs_attention", primaryAction })).toBe(attention);
      expect(homeAppOpens({ ...row("Old app", "needs_attention", true), attention })).toBe(false);
    }
    expect(homeSummaryAttention({ state: "needs_attention", primaryAction: "retry" })).toBeUndefined();
  });
  test("an incomplete uninstall explains the owner's connection issue without changing access", () => {
    const summary = {
      role: "owner", state: "needs_attention", primaryAction: "fix_connection", applied: true, removalIssue: "incomplete",
    } as const;
    const attention = homeSummaryAttention(summary);
    expect(attention).toBe("removal");
    expect(homeAppOpens({ ...row("Mail", "needs_attention", true), attention })).toBe(false);
    expect(homeSummaryAttention({ ...summary, role: "member" })).toBe("connection");
    expect(homeSummaryAttention({ ...summary, applied: false })).toBe("connection");
    expect(homeSummaryAttention({ ...summary, removalIssue: undefined })).toBe("connection");
    expect(homeSummaryAttention({ ...summary, primaryAction: "review" })).toBe("review");
    expect(homeSummaryAttention({ ...summary, state: "installed" })).toBeUndefined();
  });

  test("a confirmed old sign-in route leads to the app page and cannot hide a stronger repair", () => {
    const issue = { state: "needs_attention", primaryAction: "none", signInIssue: "issuer_changed" } as const;
    const attention = homeSummaryAttention(issue);
    expect(attention).toBe("sign_in");
    expect(homeAppOpens({ ...row("Journal", "needs_attention", true), attention })).toBeFalse();
    expect(homeSummaryAttention({ ...issue, primaryAction: "fix_connection" })).toBe("connection");
    expect(homeSummaryAttention({ ...issue, state: "installed" })).toBeUndefined();
    expect(homeSummaryAttention({ state: issue.state, primaryAction: "none" })).toBeUndefined();
    const view = { state: issue.state, status: "active", applied: true, viewerRole: "owner", primaryAction: "none",
      uninstall: { mode: "scheduled", impact: { usedBy: [] } },
      problems: [{ code: "oidc_issuer_mismatch", severity: "error" }],
    } as const;
    expect(homeAttention(view)).toBe("sign_in");
    expect(homeAttention({ ...view, problems: [], incomplete: ["identity"] })).toBeUndefined();
    expect(homeAttention({ ...view, primaryAction: "fix_connection" })).toBe("connection");
  });

  test("a tile opens the app only with an authorized screen and a healthy usable state", () => {
    expect(homeAppOpens(row("Office", "ready", true))).toBe(true);
    expect(homeAppOpens(row("Blog", "update_available", true))).toBe(true);
    // An attention summary alone is insufficient, even with a screen.
    expect(homeAppOpens(row("Mail", "needs_attention", true))).toBe(false);
    for (const state of ["installing", "uninstalling", "stopped"] as const) {
      expect(homeAppOpens(row("App", state, true)), state).toBe(false);
    }
    expect(homeAppOpens(row("Storage", "ready"))).toBe(false);
  });

  test("apps that cannot be used yet or need attention wait; an installed app without a screen does not", () => {
    for (const state of ["installing", "needs_attention", "uninstalling", "stopped"] as const) {
      expect(homeAppWaiting(row("App", state)), state).toBe(true);
    }
    expect(homeAppWaiting(row("Storage", "ready"))).toBe(false);
    expect(homeAppWaiting(row("Blog", "update_available"))).toBe(false);
    expect(homeAppWaiting(row("Mail", "needs_attention", true))).toBe(true);
  });

  test("launchable apps come before management pages, then waiting apps by urgency", () => {
    const apps = [
      row("Old Wiki", "uninstalling", true),
      row("chat", "installing", true),
      row("Zeta", "ready", true),
      row("Mail Relay", "needs_attention"),
      row("Object Storage", "stopped"),
      row("Team Blog", "update_available"),
      row("alpha", "ready", true),
      row("Broken Draft", "needs_attention"),
      row("Files", "ready"),
    ];
    const sorted = sortHomeApps(apps, (app) => app.name, "en");
    expect(sorted.map((app) => app.name)).toEqual([
      "alpha",
      "Zeta",
      "Files",
      "Team Blog",
      "Broken Draft",
      "Mail Relay",
      "chat",
      "Old Wiki",
      "Object Storage",
    ]);
    // Sorting never drops or folds away an app, and leaves the input alone.
    expect(sorted).toHaveLength(apps.length);
    expect(apps[0]!.name).toBe("Old Wiki");
  });
});

test("only a confirmed failed update can launch the active app with its authorized screen", () => {
  const view = {
    state: "needs_attention", status: "active", applied: true, viewerRole: "member", primaryAction: "retry",
    uninstall: { mode: "scheduled", impact: { usedBy: [] } },
    latestRun: { id: "run1", type: "apply", status: "failed", createdAt: "2026-12-21T00:00:00Z" },
    problems: [{ code: "run_failed", runType: "apply", runId: "run1", severity: "error", errorCode: "provider_apply_failed" }],
  } as const;
  const attention = homeAttention(view);
  expect(attention).toBe("update");
  expect(homeAppOpens({ ...row("Mail", "needs_attention", true), attention })).toBe(true);
  expect(homeAppOpens({ ...row("Mail", "needs_attention"), attention })).toBe(false);
  expect(homeAttention({ ...view, applied: false })).toBeUndefined();
  expect(homeAttention({ ...view, viewerRole: null })).toBeUndefined();
  expect(homeAttention({ ...view, status: "error" })).toBeUndefined();
  expect(homeAttention({ ...view, incomplete: ["screens"] })).toBeUndefined();
  expect(homeAttention({ ...view, latestRun: { ...view.latestRun, id: "other" } })).toBeUndefined();
  for (const errorCode of ["runner_mutation_indeterminate", "apply_output_projection_failed", "capsule_lifecycle_action_failed",
    "runtime_safety_mismatch", "uninstall_state_mismatch"]) {
    expect(homeAttention({ ...view, latestRun: { ...view.latestRun, errorCode } })).toBeUndefined();
  }
  const broken = { ...view, primaryAction: "fix_connection" } as const;
  expect(homeAttention(broken)).toBe("connection");
  const removal = homeAttention({ ...broken, problems: [{ code: "uninstall_blocked", severity: "error" }] });
  expect(removal).toBe("removal");
  expect(homeAppOpens({ ...row("Mail", "needs_attention", true), attention: removal })).toBe(false);
});

test("a change that stopped halfway is named as such, and never opens the app", () => {
  const view = {
    state: "needs_attention", status: "error", applied: true, viewerRole: "owner", primaryAction: "retry",
    uninstall: { mode: "scheduled", impact: { usedBy: [] } },
    version: { current: { sourceSnapshotId: "snap_1", ref: "v1.0.0", path: ".", commit: "a".repeat(40) },
      lastChangeFailed: true, updateAvailable: true, stale: false, autoUpdate: false },
    latestRun: { id: "run1", type: "apply", status: "failed", createdAt: "2026-12-21T00:00:00Z" },
    problems: [{ code: "run_failed", runType: "apply", runId: "run1", severity: "error", errorCode: "provider_apply_failed" }],
  } as const;
  const attention = homeAttention(view);
  expect(attention).toBe("change");
  expect(homeAppOpens({ ...row("Mail", "needs_attention", true), attention })).toBe(false);
  // A new review of the same change can fail too. The change itself is still the unfinished one.
  expect(homeAttention({ ...view, latestRun: { ...view.latestRun, id: "run2", type: "plan" },
    problems: [{ ...view.problems[0], runId: "run2", runType: "plan" }] })).toBe("change");
  // So does a review that was cancelled before the change was repeated.
  expect(homeAttention({ ...view, latestRun: { ...view.latestRun, id: "run2", type: "plan", status: "cancelled" },
    problems: [{ code: "capsule_error", severity: "error" }] })).toBe("change");
  // No version ever worked, a removal failed, or the real state is unknown: these need more than this word.
  expect(homeAttention({ ...view, version: { ...view.version, current: undefined } })).toBeUndefined();
  expect(homeAttention({ ...view, version: { ...view.version, lastChangeFailed: undefined } })).toBeUndefined();
  expect(homeAttention({ ...view, problems: [{ ...view.problems[0], runType: "destroy_apply" }] })).toBeUndefined();
  expect(homeAttention({ ...view, problems: [...view.problems, { code: "policy_blocked", severity: "error" }] })).toBeUndefined();
  for (const errorCode of ["runner_mutation_indeterminate", "apply_output_projection_failed"]) {
    expect(homeAttention({ ...view, latestRun: { ...view.latestRun, errorCode } })).toBeUndefined();
  }
  expect(homeAttention({ ...view, primaryAction: "fix_connection" })).toBe("connection");
});
