/**
 * Wave 2 regressions for AppManagePage, AppSharingSection, and RunPolicyReasons:
 * 1. App History return restoration uses `appRole()` (supports modern `viewerRole`
 *    responses without legacy role scans and refuses when `viewerRole` is `null`).
 * 2. Hidden in-page reviews (`#version` / `#settings`) surface an inline status
 *    strip with a jump-back action and an overview row detail.
 * 3. `sectionVisited`, primitive `createResource` keys (`connections`, `hosted`,
 *    `retryPreview`), `refetchHosted` in `refreshAll()`, and double-`refreshAll`
 *    suppression prevent redundant network storms.
 * 4. `AppSharingSection` loads connections for unapplied apps, distinguishes
 *    loading vs failed (+ Retry) vs loaded empty connections, and uses locale-aware
 *    delimiters (`"、"` in JA, `", "` in EN).
 * 5. `AppManagePage` passes `showPolicyReasons` to `<InstallExecution>` instead of
 *    mounting a duplicate `<RunPolicyReasons>`, and `RunPolicyReasons` recovers
 *    from transient polling failures, pauses when `document.hidden`, and aborts
 *    in-flight reads on cleanup or `runId` change.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setLocale, t } from "../../../../../dashboard/src/i18n/index.ts";
import { ControlApiError } from "../../../../../dashboard/src/lib/control-api-error.ts";
import { APP_PAGE_SECTIONS, type AppPageSection } from "../../../../../dashboard/src/lib/app-links.ts";
import {
  forgetAppHistory,
  historyReturnOlder,
  readAppHistoryReturn,
  rememberAppHistory,
} from "../../../../../dashboard/src/views/app/app-history-return.ts";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

type SolidModule = typeof import("solid-js");

async function loadSolid(): Promise<SolidModule> {
  return (await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  )) as unknown as SolidModule;
}

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

describe("Wave 2: App History return restoration (P1)", () => {
  test("AppManageWorkspace derives historyOwner from appRole() rather than readyOrUndefined(role)", () => {
    const workspace = read("views/app/AppManageWorkspace.tsx");
    const block = workspace.slice(
      workspace.indexOf("const historyOwner = () =>"),
      workspace.indexOf("const openHistoryRun ="),
    );
    expect(block).toContain("const currentRole = appRole();");
    expect(block).not.toContain("readyOrUndefined(role)");
  });

  test("historyOwner restores with viewerRole: owner/member without legacy role calls, and refuses viewerRole: null", async () => {
    const solid = await loadSolid();
    let legacyRoleReads = 0;
    const result = solid.createRoot((dispose) => {
      const [viewerRole, setViewerRole] = solid.createSignal<"owner" | "member" | null | undefined>("owner");
      const [workspaceId, setWorkspaceId] = solid.createSignal<string | undefined>("ws_alpha");
      const [viewWorkspaceId, setViewWorkspaceId] = solid.createSignal<string | undefined>("ws_alpha");
      const roleView = solid.createMemo(() =>
        workspaceId() === undefined || viewWorkspaceId() === workspaceId()
          ? { viewerRole: viewerRole(), workspaceId: viewWorkspaceId() }
          : undefined,
      );
      const projectedRole = solid.createMemo(() => roleView()?.viewerRole);
      const needsLegacyRole = solid.createMemo(() => roleView() !== undefined && projectedRole() === undefined);
      const [legacyRole] = solid.createResource(
        () => (needsLegacyRole() ? "cap_alpha" : undefined),
        async () => {
          legacyRoleReads += 1;
          return "owner" as const;
        },
      );
      const appRole = () => (projectedRole() === undefined ? legacyRole() : projectedRole() ?? undefined);
      const historyOwner = () => {
        const currentRole = appRole();
        const workspace = workspaceId();
        return workspace && currentRole
          ? JSON.stringify(["sub_1", "acc_1", workspace, currentRole])
          : undefined;
      };
      return { historyOwner, setViewerRole, setWorkspaceId, setViewWorkspaceId, dispose };
    });

    try {
      await flushMicrotasks();
      expect(legacyRoleReads).toBe(0);
      const ownerKey = result.historyOwner();
      expect(ownerKey).toBe(JSON.stringify(["sub_1", "acc_1", "ws_alpha", "owner"]));

      const firstPage = {
        runs: [{ id: "run_1" }],
        nextCursor: "cursor_2",
      } as unknown as Parameters<typeof rememberAppHistory>[1]["first"];
      const stateKey = rememberAppHistory(null, {
        appId: "cap_alpha",
        owner: ownerKey!,
        runId: "run_older",
        viewTop: 120,
        first: firstPage,
        older: {
          startCursor: "cursor_2",
          runs: [{ id: "run_older" }] as unknown as Parameters<typeof rememberAppHistory>[1]["first"]["runs"],
        },
      });
      const saved = readAppHistoryReturn({ takosumiAppHistory: stateKey });
      expect(saved?.owner).toBe(result.historyOwner());
      expect(historyReturnOlder(firstPage, saved!)?.runs).toHaveLength(1);

      // `viewerRole: null` refuses restoration and produces no owner key.
      result.setViewerRole(null);
      await flushMicrotasks();
      expect(legacyRoleReads).toBe(0);
      expect(result.historyOwner()).toBeUndefined();

      // Workspace mismatch also refuses restoration.
      result.setViewerRole("owner");
      result.setViewWorkspaceId("ws_other");
      await flushMicrotasks();
      expect(result.historyOwner()).toBeUndefined();

      // `viewerRole: "member"` produces a distinct owner key so an owner's record is not restored.
      result.setViewWorkspaceId("ws_alpha");
      result.setViewerRole("member");
      await flushMicrotasks();
      expect(result.historyOwner()).toBe(JSON.stringify(["sub_1", "acc_1", "ws_alpha", "member"]));
      expect(result.historyOwner()).not.toBe(saved?.owner);

      // Legacy server (`viewerRole: undefined`) falls back to legacy role resolution.
      result.setViewerRole(undefined);
      await flushMicrotasks();
      expect(legacyRoleReads).toBe(1);
      expect(result.historyOwner()).toBe(JSON.stringify(["sub_1", "acc_1", "ws_alpha", "owner"]));
    } finally {
      forgetAppHistory("cap_alpha");
      result.dispose();
    }
  });
});

describe("Wave 2: Hidden in-page review surface (P1)", () => {
  test("AppManagePage & AppManageWorkspace compute hiddenReview, render calm callout strip with jump-back button, and mark overview row", () => {
    const page = read("views/app/AppManagePage.tsx");
    const workspace = read("views/app/AppManageWorkspace.tsx");
    expect(workspace).toContain("const hiddenReview = createMemo(() => {");
    expect(workspace).toContain('data-testid="app-hidden-review"');
    expect(workspace).toContain('class="ap-callout ap-callout-info"');
    expect(workspace).toContain("openSection(pending().section)");
    expect(workspace).toContain('t("app.review.openInSectionTitle"');
    expect(workspace).toContain('t("app.review.openInSectionBody")');
    expect(workspace).toContain('t("app.review.openInSectionCta")');
    expect(page).toContain('review()?.section === "version"');
    expect(page).toContain('review()?.section === "settings"');
    expect(page).toContain('t("app.review.openBadge")');
  });

  test("hiddenReview tracks visibility accurately across overview, settings, connections, version, and attention", async () => {
    const solid = await loadSolid();
    type Section = AppPageSection | undefined;
    type Review = { readonly section: "attention" | "version" | "settings"; readonly planRunId: string } | undefined;

    const result = solid.createRoot((dispose) => {
      const [managed, setManaged] = solid.createSignal(true);
      const [review, setReview] = solid.createSignal<Review>(undefined);
      const [activeSection, setActiveSection] = solid.createSignal<Section>(undefined);

      const hiddenReview = solid.createMemo(() => {
        if (!managed()) return undefined;
        const active = review();
        if (!active || active.section === "attention") return undefined;
        const current = activeSection();
        if (active.section === "settings") {
          return current === "settings" || current === "connections" ? undefined : active;
        }
        return current === active.section ? undefined : active;
      });

      return { hiddenReview, setManaged, setReview, setActiveSection, dispose };
    });

    try {
      expect(result.hiddenReview()).toBeUndefined();

      // Attention review is always shown via AppAttentionSection, never hidden.
      result.setReview({ section: "attention", planRunId: "run_1" });
      expect(result.hiddenReview()).toBeUndefined();

      // Version review: visible only on #version; hidden on overview, #danger, #settings.
      result.setReview({ section: "version", planRunId: "run_2" });
      result.setActiveSection("version");
      expect(result.hiddenReview()).toBeUndefined();
      result.setActiveSection(undefined);
      expect(result.hiddenReview()?.section).toBe("version");
      result.setActiveSection("danger");
      expect(result.hiddenReview()?.section).toBe("version");

      // Settings review: visible on BOTH #settings and #connections; hidden on overview and #version.
      result.setReview({ section: "settings", planRunId: "run_3" });
      result.setActiveSection("settings");
      expect(result.hiddenReview()).toBeUndefined();
      result.setActiveSection("connections");
      expect(result.hiddenReview()).toBeUndefined();
      result.setActiveSection(undefined);
      expect(result.hiddenReview()?.section).toBe("settings");
      result.setActiveSection("version");
      expect(result.hiddenReview()?.section).toBe("settings");

      // Unmanaged / destroyed app never advertises a hidden review jump target.
      result.setManaged(false);
      expect(result.hiddenReview()).toBeUndefined();
    } finally {
      result.dispose();
    }
  });
});

describe("Wave 2: Eliminate redundant network storms on AppManagePage (P1)", () => {
  test("AppManageWorkspace uses visited-first memoized sectionVisited, primitive resource keys, refetchHosted, and single refreshAll", () => {
    const workspace = read("views/app/AppManageWorkspace.tsx");
    expect(workspace).toContain("visited().capsuleId === capsuleId() && visited().sections.has(section)");
    const memoBlock = workspace.slice(workspace.indexOf("const visitedSectionMemos"), workspace.indexOf("const settingsPane ="));
    expect(memoBlock.indexOf("visited().sections.has(section)")).toBeLessThan(memoBlock.indexOf("requestedSection() === section"));

    // No inline object literals for connections, hosted, or retryPreview createResource sources.
    expect(workspace).not.toContain("? { workspaceId: workspaceId() } : null");
    expect(workspace).not.toContain("? { workspaceId: inst.workspaceId, capsuleId: inst.id }");
    expect(workspace).not.toContain("? { runId: problem.runId, inst }");

    // refetchHosted is destructured and invoked inside refreshAll, and
    // activeRefreshAll is scoped strictly around refetchApp() so slow sibling
    // reads cannot suppress a later working -> done poll refresh.
    expect(workspace).toContain("const [hosted, { refetch: refetchHosted }] = createResource(");
    const refreshBlock = workspace.slice(workspace.indexOf("const refreshAll = async () =>"), workspace.indexOf("// While the server is working"));
    expect(refreshBlock).toContain("refetchHosted()");
    const allSettledIndex = refreshBlock.indexOf("await Promise.allSettled([");
    expect(allSettledIndex).toBeGreaterThan(0);
    const appRefreshBlock = refreshBlock.slice(refreshBlock.indexOf("const appRefresh ="), allSettledIndex);
    const allSettledBlock = refreshBlock.slice(allSettledIndex);
    expect(refreshBlock.indexOf("resetAppOwnershipCache();")).toBeLessThan(refreshBlock.indexOf("activeRefreshAll += 1"));
    expect(refreshBlock.indexOf("clearCaches();")).toBeLessThan(refreshBlock.indexOf("activeRefreshAll += 1"));
    expect(appRefreshBlock).toContain("activeRefreshAll += 1");
    expect(appRefreshBlock).toContain("return await refetchApp();");
    expect(appRefreshBlock).toContain("activeRefreshAll -= 1");
    expect(allSettledBlock).toContain("appRefresh,");
    expect(allSettledBlock).not.toContain("activeRefreshAll");
    expect(workspace).toContain("if (wasWorking === true && working === false && activeRefreshAll === 0) void refreshAll();");
  });

  test("visitedSectionMemos and primitive resource keys do not re-fetch on pane switches or unchanged polls", async () => {
    const solid = await loadSolid();
    let createdEffectRuns = 0;
    let connectionsFetches = 0;
    let hostedFetches = 0;
    let retryPreviewFetches = 0;

    const harness = solid.createRoot((dispose) => {
      const [capsuleId, setCapsuleId] = solid.createSignal("cap_1");
      const [requestedSection, setRequestedSection] = solid.createSignal<AppPageSection | undefined>(undefined);
      const [visited, setVisited] = solid.createSignal<{
        readonly capsuleId: string;
        readonly sections: ReadonlySet<AppPageSection>;
      }>({ capsuleId: capsuleId(), sections: new Set() });

      const visitedSectionMemos = Object.fromEntries(
        (Object.keys(APP_PAGE_SECTIONS) as AppPageSection[]).map((section) => [
          section,
          solid.createMemo(() =>
            (visited().capsuleId === capsuleId() && visited().sections.has(section)) ||
            requestedSection() === section,
          ),
        ]),
      ) as Record<AppPageSection, () => boolean>;
      const sectionVisited = (...sections: readonly AppPageSection[]) =>
        sections.some((section) => visitedSectionMemos[section]());
      solid.createEffect(solid.on([capsuleId, requestedSection], ([id, section]) => {
        setVisited((previous) => {
          const seen = previous.capsuleId === id ? previous.sections : new Set<AppPageSection>();
          if (!section || seen.has(section)) return previous.capsuleId === id ? previous : { capsuleId: id, sections: seen };
          return { capsuleId: id, sections: new Set([...seen, section]) };
        });
      }));
      const settingsVisited = solid.createMemo(() => sectionVisited("settings", "connections"));
      const resourcesVisited = () => sectionVisited("created");

      solid.createEffect(() => {
        if (resourcesVisited()) createdEffectRuns += 1;
      });

      const [inst, setInst] = solid.createSignal({
        id: "cap_1",
        workspaceId: "ws_alpha",
        environment: "production",
        currentStateVersionId: "sv_1",
        currentStateGeneration: 1,
        status: "error",
        compatibilityReportId: undefined as string | undefined,
      });
      const [appState, setAppState] = solid.createSignal({
        applied: true,
        state: "needs_attention",
        primaryAction: "retry",
        problemRunId: "run_fail_1",
      });
      const workspaceId = solid.createMemo(() => inst().workspaceId);

      solid.createResource(
        () => (settingsVisited() || resourcesVisited() || sectionVisited("sharing") ? (workspaceId() ?? "") : null),
        async () => {
          connectionsFetches += 1;
          return [];
        },
      );
      solid.createResource(
        () => (resourcesVisited() ? JSON.stringify([inst().workspaceId, inst().id]) : null),
        async () => {
          hostedFetches += 1;
          return [];
        },
      );
      solid.createResource(
        () =>
          appState().applied && appState().primaryAction === "retry" && appState().problemRunId
            ? JSON.stringify([
                appState().problemRunId,
                inst().id,
                inst().workspaceId,
                inst().environment,
                inst().currentStateVersionId ?? null,
                inst().currentStateGeneration,
                inst().status,
                inst().compatibilityReportId ?? null,
              ])
            : null,
        async () => {
          retryPreviewFetches += 1;
          return { kind: "installed", recorded: false };
        },
      );

      return { setRequestedSection, setInst, setAppState, setCapsuleId, resourcesVisited, dispose };
    });

    try {
      await flushMicrotasks();
      expect(createdEffectRuns).toBe(0);
      expect(connectionsFetches).toBe(0);
      expect(hostedFetches).toBe(0);
      expect(retryPreviewFetches).toBe(1);

      // Visit #created once -> triggers created effect, connections, hosted exactly once.
      harness.setRequestedSection("created");
      await flushMicrotasks();
      expect(createdEffectRuns).toBe(1);
      expect(connectionsFetches).toBe(1);
      expect(hostedFetches).toBe(1);

      // Switching between overview, #history, #settings, #sharing, and back to #created must not re-fetch!
      for (const next of [undefined, "history", "settings", "sharing", undefined, "created", "links"] as const) {
        harness.setRequestedSection(next);
        await flushMicrotasks();
      }
      expect(createdEffectRuns).toBe(1);
      expect(connectionsFetches).toBe(1);
      expect(hostedFetches).toBe(1);

      // Repeated 5s/15s polls returning new object identities with unchanged fields must not re-fetch!
      for (let poll = 0; poll < 3; poll += 1) {
        harness.setInst((current) => ({ ...current }));
        harness.setAppState((current) => ({ ...current }));
        await flushMicrotasks();
      }
      expect(connectionsFetches).toBe(1);
      expect(hostedFetches).toBe(1);
      expect(retryPreviewFetches).toBe(1);

      // A genuine state change (new failed runId) DOES re-fetch retryPreview once.
      harness.setAppState((current) => ({ ...current, problemRunId: "run_fail_2" }));
      await flushMicrotasks();
      expect(retryPreviewFetches).toBe(2);

      // Switching to a different app resets visited state cleanly.
      harness.setRequestedSection(undefined);
      harness.setCapsuleId("cap_2");
      await flushMicrotasks();
      expect(harness.resourcesVisited()).toBe(false);
    } finally {
      harness.dispose();
    }
  });

  test("refreshAfterReview suppresses duplicate refreshAll when refetchApp transitions working -> done", async () => {
    const solid = await loadSolid();
    let refreshAllCalls = 0;
    let serverState: "updating" | "installed" = "updating";

    const harness = solid.createRoot((dispose) => {
      const [app, { refetch: refetchApp }] = solid.createResource(async () => ({ state: serverState }));
      let activeRefreshAll = 0;
      const refreshAll = async () => {
        refreshAllCalls += 1;
        const appRefresh = (async () => {
          activeRefreshAll += 1;
          try {
            return await refetchApp();
          } finally {
            activeRefreshAll -= 1;
          }
        })();
        await Promise.allSettled([appRefresh]);
      };

      solid.createEffect(
        solid.on(
          () => {
            const view = app();
            return view ? view.state === "updating" : undefined;
          },
          (working, wasWorking) => {
            if (wasWorking === true && working === false && activeRefreshAll === 0) {
              void refreshAll();
            }
          },
          { defer: true },
        ),
      );

      return { refreshAll, refetchApp, dispose };
    });

    try {
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(0);

      // Completing a review triggers refreshAfterReview -> refreshAll; refetchApp sees "installed"
      // and must NOT trigger a second immediate refreshAll().
      serverState = "installed";
      await harness.refreshAll();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(1);

      // If work later starts again and finishes via background poll (outside refreshAll),
      // the working -> done transition DOES trigger refreshAll once.
      serverState = "updating";
      await harness.refetchApp();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(1);

      serverState = "installed";
      await harness.refetchApp();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(2);
    } finally {
      harness.dispose();
    }
  });

  test("activeRefreshAll is scoped strictly around refetchApp so a slow sibling read cannot suppress a subsequent working -> done poll", async () => {
    const solid = await loadSolid();
    let refreshAllCalls = 0;
    let serverState: "updating" | "installed" = "updating";
    const siblingResolvers: Array<() => void> = [];

    const harness = solid.createRoot((dispose) => {
      const [app, { refetch: refetchApp }] = solid.createResource(async () => ({ state: serverState }));
      const refetchSlowSibling = () =>
        new Promise<void>((resolve) => {
          siblingResolvers.push(resolve);
        });
      let activeRefreshAll = 0;
      const refreshAll = async () => {
        refreshAllCalls += 1;
        const appRefresh = (async () => {
          activeRefreshAll += 1;
          try {
            return await refetchApp();
          } finally {
            activeRefreshAll -= 1;
          }
        })();
        await Promise.allSettled([appRefresh, refetchSlowSibling()]);
      };

      solid.createEffect(
        solid.on(
          () => {
            const view = app();
            return view ? view.state === "updating" : undefined;
          },
          (working, wasWorking) => {
            if (wasWorking === true && working === false && activeRefreshAll === 0) {
              void refreshAll();
            }
          },
          { defer: true },
        ),
      );

      return {
        refreshAll,
        refetchApp,
        activeRefreshAll: () => activeRefreshAll,
        dispose,
      };
    });

    try {
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(0);

      // Kick off a refreshAll while the app is still "updating", with a slow sibling
      // read that stays in flight after refetchApp() has already settled.
      const pendingRefreshAll = harness.refreshAll();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(1);
      expect(siblingResolvers).toHaveLength(1);
      expect(harness.activeRefreshAll()).toBe(0);

      // While that slow sibling read is still pending, a background poll observes
      // working: true -> false. Because activeRefreshAll already returned to 0 after
      // refetchApp() settled, this poll refresh MUST NOT be suppressed.
      serverState = "installed";
      await harness.refetchApp();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(2);
      expect(siblingResolvers).toHaveLength(2);
      expect(harness.activeRefreshAll()).toBe(0);

      // Even if a slow sibling is still pending when a subsequent refreshAll itself
      // observes working: true -> false inside refetchApp(), duplicate suppression
      // still holds.
      serverState = "updating";
      await harness.refetchApp();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(2);

      serverState = "installed";
      const secondRefreshAll = harness.refreshAll();
      await flushMicrotasks();
      expect(refreshAllCalls).toBe(3);
      expect(harness.activeRefreshAll()).toBe(0);

      for (const resolve of siblingResolvers) resolve();
      await Promise.all([pendingRefreshAll, secondRefreshAll]);
    } finally {
      harness.dispose();
    }
  });
});

describe("Wave 2: AppSharingSection loading/error/Retry, unapplied apps, and EN delimiter (P1)", () => {
  test("AppManageWorkspace loads connections for unapplied sharing and passes loading/error/retry props", () => {
    const workspace = read("views/app/AppManageWorkspace.tsx");
    expect(workspace).toContain(
      'isOwner() && ((!destroyed() && sectionVisited("sharing")) || (managed() && (settingsVisited() || resourcesVisited())))',
    );
    expect(workspace).toContain("connectionNames={!connections.error && isSettled(connections)");
    expect(workspace).toContain("connectionsLoading={connections.loading}");
    expect(workspace).toContain("connectionsFailed={Boolean(connections.error)}");
    expect(workspace).toContain("onRetryConnections={() => {");
    expect(workspace).toContain("refetchConnections()");
  });

  test("AppSharingSection separates loading, failed (+ Retry), and loaded empty connections and uses locale delimiter", () => {
    const sharing = read("views/app/AppSharingSection.tsx");
    expect(sharing).toContain('locale() === "ja" ? "、" : ", "');
    expect(sharing).not.toContain('props.connectionNames?.join("、")');
    expect(sharing).toContain('data-testid="app-sharing-connections-loading"');
    expect(sharing).toContain('data-testid="app-sharing-connections-error"');
    expect(sharing).toContain('t("conn.list.error")');
    expect(sharing).toContain('type="button" variant="secondary" onClick={() => retry()()}');
    // Transfers resource also uses a primitive key rather than an inline object literal.
    expect(sharing).toContain("JSON.stringify([props.capsuleId, owner()])");
  });

  test("connection list formatting uses 、 in JA, ', ' in EN, and fallback copy only when loaded empty", () => {
    const formatNames = (list: readonly string[] | undefined) => {
      const summary = list?.join(t("app.sharing.title") === "共有" ? "、" : ", ");
      return summary || t("app.sharing.noConnections");
    };
    setLocale("ja");
    expect(formatNames(["Cloudflare", "AWS"])).toBe("Cloudflare、AWS");
    expect(formatNames([])).toBe("現在接続なし");
    setLocale("en");
    expect(formatNames(["Cloudflare", "AWS"])).toBe("Cloudflare, AWS");
    expect(formatNames([])).toBe("no personal connections");
  });

  test("unapplied-app owner visiting sharing activates connections resource even when workspaceId is empty", async () => {
    const solid = await loadSolid();
    const fetchedKeys: (string | undefined)[] = [];

    const harness = solid.createRoot((dispose) => {
      const [applied, setApplied] = solid.createSignal(false);
      const [destroyed, setDestroyed] = solid.createSignal(false);
      const [isOwner] = solid.createSignal(true);
      const [sharingVisited, setSharingVisited] = solid.createSignal(false);
      const [workspaceId] = solid.createSignal<string | undefined>(undefined);
      const managed = () => applied() && !destroyed();

      solid.createResource(
        () => (isOwner() && ((!destroyed() && sharingVisited()) || (managed() && false)) ? (workspaceId() ?? "") : null),
        async (key) => {
          fetchedKeys.push(key || undefined);
          return [];
        },
      );

      return { setApplied, setDestroyed, setSharingVisited, dispose };
    });

    try {
      await flushMicrotasks();
      expect(fetchedKeys).toEqual([]);

      // Unapplied app (`applied === false`, `managed() === false`) still fetches on sharing visit.
      harness.setSharingVisited(true);
      await flushMicrotasks();
      expect(fetchedKeys).toEqual([undefined]);

      // Destroyed app does not fetch again.
      harness.setDestroyed(true);
      await flushMicrotasks();
      expect(fetchedKeys).toEqual([undefined]);
    } finally {
      harness.dispose();
    }
  });

  test("retrying connections after an error does not expose stale connectionNames while connections.error is still set during refreshing", async () => {
    const solid = await loadSolid();
    type Connection = { readonly id: string; readonly displayName?: string; readonly scope?: string };
    const isSettled = (resource: { readonly state: string }) =>
      resource.state === "ready" || resource.state === "refreshing";
    const settledValue = <T,>(resource: { readonly state: string; readonly latest: T | undefined }) =>
      isSettled(resource) ? solid.untrack(() => resource.latest) : undefined;

    const createHarness = (queue: Array<() => Promise<readonly Connection[]>>) =>
      solid.createRoot((dispose) => {
        const [connections, { refetch: refetchConnections }] = solid.createResource(async () => {
          const next = queue.shift();
          if (!next) throw new Error("unexpected fetch");
          return await next();
        });
        const connectionNames = () =>
          !connections.error && isSettled(connections)
            ? (settledValue(connections) ?? [])
                .filter((connection) => connection.scope !== "operator")
                .map((connection) => connection.displayName || connection.id)
            : undefined;
        const sharingUiState = () => {
          if (connectionNames() !== undefined) return "ready";
          if (Boolean(connections.error) && !connections.loading) return "error";
          return "loading";
        };
        return { connections, refetchConnections, connectionNames, sharingUiState, dispose };
      });

    // Case 1: Initial load succeeds, subsequent refresh fails, then retry is in flight.
    let resolveRetryAfterRefreshError!: (value: readonly Connection[]) => void;
    const refreshErrorHarness = createHarness([
      async () => [
        { id: "conn_cf", displayName: "Cloudflare", scope: "user" },
        { id: "conn_op", displayName: "Operator", scope: "operator" },
      ],
      async () => {
        throw new Error("refresh failed");
      },
      () =>
        new Promise<readonly Connection[]>((resolve) => {
          resolveRetryAfterRefreshError = resolve;
        }),
    ]);

    try {
      await flushMicrotasks();
      expect(refreshErrorHarness.connections.state).toBe("ready");
      expect(refreshErrorHarness.connectionNames()).toEqual(["Cloudflare"]);
      expect(refreshErrorHarness.sharingUiState()).toBe("ready");

      // Trigger a refresh that fails; resource enters "errored" with error set.
      void Promise.resolve(refreshErrorHarness.refetchConnections()).catch(() => undefined);
      await flushMicrotasks();
      expect(refreshErrorHarness.connections.state).toBe("errored");
      expect(Boolean(refreshErrorHarness.connections.error)).toBe(true);
      expect(refreshErrorHarness.connectionNames()).toBeUndefined();
      expect(refreshErrorHarness.sharingUiState()).toBe("error");

      // Retry while errored: SolidJS enters "refreshing" while keeping the prior
      // error AND the stale pre-error latest value. connectionNames MUST stay
      // undefined (showing loading) instead of flashing stale ["Cloudflare"].
      const retryPromise = Promise.resolve(refreshErrorHarness.refetchConnections()).catch(() => undefined);
      expect(refreshErrorHarness.connections.state).toBe("refreshing");
      expect(refreshErrorHarness.connections.loading).toBe(true);
      expect(Boolean(refreshErrorHarness.connections.error)).toBe(true);
      expect(isSettled(refreshErrorHarness.connections)).toBe(true);
      expect(settledValue(refreshErrorHarness.connections)?.map((c) => c.id)).toEqual(["conn_cf", "conn_op"]);
      expect(refreshErrorHarness.connectionNames()).toBeUndefined();
      expect(refreshErrorHarness.sharingUiState()).toBe("loading");

      // Once the retry resolves, fresh connectionNames appear and error clears.
      resolveRetryAfterRefreshError([{ id: "conn_aws", displayName: "AWS", scope: "user" }]);
      await retryPromise;
      await flushMicrotasks();
      expect(refreshErrorHarness.connections.state).toBe("ready");
      expect(refreshErrorHarness.connections.error).toBeUndefined();
      expect(refreshErrorHarness.connectionNames()).toEqual(["AWS"]);
      expect(refreshErrorHarness.sharingUiState()).toBe("ready");
    } finally {
      refreshErrorHarness.dispose();
    }

    // Case 2: Initial load itself fails, then retry is in flight.
    let resolveRetryAfterInitialError!: (value: readonly Connection[]) => void;
    const initialErrorHarness = createHarness([
      async () => {
        throw new Error("initial load failed");
      },
      () =>
        new Promise<readonly Connection[]>((resolve) => {
          resolveRetryAfterInitialError = resolve;
        }),
    ]);

    try {
      await flushMicrotasks();
      expect(initialErrorHarness.connections.state).toBe("errored");
      expect(initialErrorHarness.connectionNames()).toBeUndefined();
      expect(initialErrorHarness.sharingUiState()).toBe("error");

      const retryPromise = Promise.resolve(initialErrorHarness.refetchConnections()).catch(() => undefined);
      expect(initialErrorHarness.connections.state).toBe("refreshing");
      expect(initialErrorHarness.connections.loading).toBe(true);
      expect(Boolean(initialErrorHarness.connections.error)).toBe(true);
      expect(isSettled(initialErrorHarness.connections)).toBe(true);
      expect(initialErrorHarness.connectionNames()).toBeUndefined();
      expect(initialErrorHarness.sharingUiState()).toBe("loading");

      resolveRetryAfterInitialError([]);
      await retryPromise;
      await flushMicrotasks();
      expect(initialErrorHarness.connections.state).toBe("ready");
      expect(initialErrorHarness.connectionNames()).toEqual([]);
      expect(initialErrorHarness.sharingUiState()).toBe("ready");
    } finally {
      initialErrorHarness.dispose();
    }
  });
});

describe("Wave 2: Deduplicated RunPolicyReasons & resilient polling (P2)", () => {
  test("AppManagePage passes showPolicyReasons to InstallExecution instead of mounting duplicate RunPolicyReasons", () => {
    const page = read("views/app/AppManagePage.tsx");
    const reviewPanel = read("views/app/AppReviewPanel.tsx");
    expect(page).not.toContain('import RunPolicyReasons from "./RunPolicyReasons.tsx"');
    expect(page).not.toContain("<RunPolicyReasons");
    expect(reviewPanel).not.toContain('import RunPolicyReasons from "./RunPolicyReasons.tsx"');
    expect(reviewPanel).not.toContain("<RunPolicyReasons");
    expect(reviewPanel).toContain("showPolicyReasons={!ctrl.policyReasonsOnCard(active().planRunId)}");
  });

  test("RunPolicyReasons source wires AbortController, run.loading tracking, and visibilitychange pause/resume", () => {
    const src = read("views/app/RunPolicyReasons.tsx");
    expect(src).toContain("new AbortController()");
    expect(src).toContain("activeRequest?.abort()");
    expect(src).toContain("signal: controller.signal");
    expect(src).toContain("const loading = run.loading;");
    expect(src).toContain("visibilitychange");
    expect(src).toContain("document.hidden");
  });

  test("RunPolicyReasons polling recovers after transient refetch error, pauses while hidden, and aborts on runId change/cleanup", async () => {
    const solid = await loadSolid();
    const listeners = new Map<string, Set<() => void>>();
    let docHidden = false;
    const fakeDocument = {
      get hidden() {
        return docHidden;
      },
      addEventListener(event: string, fn: () => void) {
        let set = listeners.get(event);
        if (!set) listeners.set(event, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(event: string, fn: () => void) {
        listeners.get(event)?.delete(fn);
      },
      dispatchVisibility(hidden: boolean) {
        docHidden = hidden;
        for (const fn of listeners.get("visibilitychange") ?? []) fn();
      },
    };

    type RunResult = { id: string; capsuleId: string; status: string; policyReasons: readonly unknown[] };
    const signals: AbortSignal[] = [];
    const scheduled: { readonly fn: () => void; cleared: boolean }[] = [];
    const schedule = (fn: () => void) => {
      const entry = { fn, cleared: false };
      scheduled.push(entry);
      return entry;
    };
    const clear = (entry: { cleared: boolean }) => {
      entry.cleared = true;
    };

    const queue: Array<() => Promise<RunResult>> = [];

    const harness = solid.createRoot((dispose) => {
      const [runId, setRunId] = solid.createSignal("run_1");
      let activeRequest: AbortController | undefined;
      solid.onCleanup(() => {
        activeRequest?.abort();
        activeRequest = undefined;
      });
      const [run, { refetch }] = solid.createResource(
        () => runId(),
        async (id) => {
          activeRequest?.abort();
          const controller = new AbortController();
          activeRequest = controller;
          signals.push(controller.signal);
          try {
            const next = queue.shift();
            if (!next) {
              return await new Promise<RunResult>((_resolve, reject) => {
                controller.signal.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            return await next();
          } finally {
            if (activeRequest === controller) activeRequest = undefined;
          }
        },
      );
      const isRefusal = (error: unknown) =>
        error instanceof ControlApiError && (error.status === 401 || error.status === 403 || error.status === 404);
      const latest = solid.createMemo<RunResult | undefined>((previous) => {
        if (run.error) {
          return !isRefusal(run.error) && previous?.id === runId() ? previous : undefined;
        }
        const value = run.state === "ready" || run.state === "refreshing" ? run() : undefined;
        return value?.id === runId() ? value : previous?.id === runId() ? previous : undefined;
      });
      const [hidden, setHidden] = solid.createSignal(fakeDocument.hidden);
      const onVisibilityChange = () => setHidden(fakeDocument.hidden);
      fakeDocument.addEventListener("visibilitychange", onVisibilityChange);
      solid.onCleanup(() => fakeDocument.removeEventListener("visibilitychange", onVisibilityChange));

      solid.createEffect(() => {
        const value = latest();
        const loading = run.loading;
        if (!value || (value.status !== "queued" && value.status !== "running")) return;
        if (loading || hidden()) return;
        const timer = schedule(() => {
          if (!run.loading && !fakeDocument.hidden) void refetch();
        });
        solid.onCleanup(() => clear(timer));
      });

      return { run, latest, setRunId, dispose };
    });

    try {
      // 1. First read returns "running" -> schedules first poll.
      queue.push(async () => ({ id: "run_1", capsuleId: "cap_1", status: "running", policyReasons: [] }));
      // Trigger after root setup? Note: resource ran synchronously during createRoot without queue item!
      // Abort that initial pending read by switching to run_2, verifying AbortController on runId change!
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      queue.length = 0;
      queue.push(
        async () => ({ id: "run_2", capsuleId: "cap_1", status: "running", policyReasons: [] }),
        async () => {
          throw new ControlApiError(503, "unavailable", "transient");
        },
        async () => ({ id: "run_2", capsuleId: "cap_1", status: "running", policyReasons: [] }),
        async () => ({
          id: "run_2",
          capsuleId: "cap_1",
          status: "succeeded",
          policyReasons: [{ code: "provider_not_allowed", layer: "provider" }],
        }),
      );
      harness.setRunId("run_2");
      expect(signals[0]!.aborted).toBe(true);
      await flushMicrotasks();

      // First read for run_2 succeeded as "running" -> 1 active timer scheduled.
      expect(harness.latest()?.status).toBe("running");
      const activeTimers = () => scheduled.filter((entry) => !entry.cleared);
      expect(activeTimers()).toHaveLength(1);

      // 2. Fire timer -> transient 503 failure -> MUST NOT stall; schedules another timer!
      const tick1 = activeTimers()[0]!;
      tick1.fn();
      await flushMicrotasks();
      expect(harness.run.error).toBeInstanceOf(ControlApiError);
      expect(harness.latest()?.status).toBe("running");
      expect(activeTimers().filter((entry) => entry !== tick1)).toHaveLength(1);

      // 3. Hide document -> active timer is cleared (ticks paused while hidden).
      fakeDocument.dispatchVisibility(true);
      expect(activeTimers().filter((entry) => entry !== tick1)).toHaveLength(0);

      // 4. Show document -> timer resumes on visibilitychange!
      fakeDocument.dispatchVisibility(false);
      const tick2 = activeTimers().filter((entry) => entry !== tick1)[0];
      expect(tick2).toBeDefined();

      // 5. Fire resumed timer -> returns "running" -> schedules next tick -> returns "succeeded" -> stops!
      tick2!.fn();
      await flushMicrotasks();
      const tick3 = activeTimers().filter((entry) => entry !== tick1 && entry !== tick2)[0];
      expect(tick3).toBeDefined();
      tick3!.fn();
      await flushMicrotasks();
      expect(harness.latest()?.status).toBe("succeeded");
      expect(harness.latest()?.policyReasons).toHaveLength(1);
      expect(activeTimers().filter((entry) => entry !== tick1 && entry !== tick2 && entry !== tick3)).toHaveLength(0);

      // 6. A 403 refusal during polling retires `latest` and stops polling.
      queue.push(
        async () => ({ id: "run_refused", capsuleId: "cap_1", status: "running", policyReasons: [] }),
        async () => {
          throw new ControlApiError(403, "forbidden", "denied");
        },
      );
      harness.setRunId("run_refused");
      await flushMicrotasks();
      const refusedTick = activeTimers().at(-1);
      expect(refusedTick).toBeDefined();
      refusedTick!.fn();
      await flushMicrotasks();
      expect(harness.latest()).toBeUndefined();
      expect(activeTimers().filter((entry) => entry !== tick1 && entry !== tick2 && entry !== tick3 && entry !== refusedTick)).toHaveLength(0);

      // 7. Start a new pending runId and dispose -> verifies AbortController aborts on cleanup!
      harness.setRunId("run_3");
      const lastSignal = signals.at(-1)!;
      expect(lastSignal.aborted).toBe(false);
      harness.dispose();
      expect(lastSignal.aborted).toBe(true);
      expect(listeners.get("visibilitychange")?.size ?? 0).toBe(0);
    } finally {
      harness.dispose();
    }
  });
});
