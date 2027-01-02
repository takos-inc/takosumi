/**
 * Source-level invariants of the installed-app page (TASK-0115). These lock
 * the safety rules a refactor must not drop: the app's state, primary action,
 * problems, screens and history come from the control plane's own per-app
 * reads (never a Workspace-wide window), every change is reviewed in place
 * and applies only from an explicit "Allow and …" click, a removal keeps its
 * confirmation, requests keep their idempotency keys, and information the
 * behavior does not need stays out of the UI.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { appViewIncomplete } from "../../../../../dashboard/src/lib/app-page.ts";
import { isAppRemovalRun } from "../../../../../dashboard/src/lib/app-access.ts";
import { appUninstallFailure } from "../../../../../dashboard/src/lib/capsule-uninstall.ts";
import type { CapsuleAppView } from "../../../../../dashboard/src/lib/control-api.ts";
import { consolidateAttentionProblems } from "../../../../../dashboard/src/views/app/app-attention-problems.ts";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const page = read("views/app/AppManagePage.tsx");
const workspace = read("views/app/AppManageWorkspace.tsx");
const attention = read("views/app/AppAttentionSection.tsx");
const version = read("views/app/AppVersionSection.tsx");
const settings = read("views/app/AppSettingsSection.tsx");
const linked = read("views/app/AppLinkedSection.tsx");
const created = read("views/app/AppCreatedSection.tsx");
const history = read("views/app/AppHistorySection.tsx");
const ui = read("views/app/app-ui.tsx");
const appPageStyles = read("views/app/app-page.css");
const uninstallFlow = read("views/app/AppUninstallFlow.tsx");
const route = read("views/app/AppPage.tsx");
const reads = read("views/app/app-management-reads.ts");
const reviewPanel = read("views/app/AppReviewPanel.tsx");
const danger = read("views/app/AppDangerSection.tsx");
const uninstallActions = read("views/app/app-uninstall-actions.ts");
const secondaryActions = read("views/app/app-secondary-actions.ts");
const execution = read("views/new/InstallExecution.tsx");
const allAppSources = [
  page,
  workspace,
  attention,
  version,
  settings,
  linked,
  created,
  history,
  ui,
  route,
  reads,
  reviewPanel,
  danger,
  uninstallActions,
  secondaryActions,
].join("\n");

describe("installed app page", () => {
  test("the canonical route renders the one app page", () => {
    expect(route).toContain("<AppManagePage");
    expect(route).toContain("appPageSectionFromHash(location.hash)");
  });

  test("overview shows attention before flat consumer navigation and preserves its behavior sections", () => {
    const shellOrder = [
      'data-testid="app-header"',
      "ws().renderTop()",
      'data-testid="app-management"',
      "<AppManageWorkspace",
    ].map((marker) => page.indexOf(marker));
    expect(shellOrder.every((index) => index > 0)).toBe(true);
    expect([...shellOrder].sort((a, b) => a - b)).toEqual(shellOrder);
    const workspaceOrder = [
      "<AppAttentionSection",
      "<AppVersionSection",
      "<AppSettingsSection",
      "<AppLinkedSection",
      "<AppCreatedSection",
      "<AppHistorySection",
      'id="danger"',
    ].map((marker) => workspace.indexOf(marker));
    expect(workspaceOrder.every((index) => index > 0)).toBe(true);
    expect([...workspaceOrder].sort((a, b) => a - b)).toEqual(workspaceOrder);
    // Flat overview: never hide core controls behind a collapsed "その他の管理" disclosure.
    expect(page).not.toContain('t("app.jump.more")');
    expect(page).not.toContain('class="ap-management-more"');
    expect(page).toContain('data-testid="app-home-back"');
    expect(page).toContain('data-testid="app-status-pill"');
    expect(page).toContain('data-testid="app-shared-badge"');
    expect(page).toContain('data-testid="app-header-update"');
    expect(page).toContain('data-testid="app-overview-uninstall"');
    expect(page).toContain('view.primaryAction === "view_resources" && view.screens.length === 0');
    expect(page).toContain('label: "app.status.ready", tone: installedWithoutScreens(view) ? "muted" : "ok"');
    expect(page).toContain('!isOwner() || !installedWithoutScreens(view())');
    expect(page).toContain('t("app.jump.appSettings")');
    expect(page).toContain('t("app.jump.detailsHistory")');
    expect(page).toContain('managementRow("history", "app.history.title"');
    expect(page).toContain('managementRow("created", "app.manage.resources"');
    // Hide the back-to-overview button once the app is destroyed.
    expect(page).toContain('when={activeSection() && !destroyed()}');
    // Section fragments the URL may name exist on the page.
    expect(attention).toContain('id="attention"');
    expect(version).toContain('id="version"');
    expect(workspace).toContain('const settingsPane = () => activeSection() === "connections" ? "connections" : "settings"');
    expect(workspace).toContain('id={settingsPane()}');
    expect(linked).toContain('id="links"');
    expect(created).toContain('id="created"');
    expect(history).toContain('id="history"');
  });

  test("a long app pane keeps its return link available below the sticky header", () => {
    expect(page).toContain('class="ap-section-back" data-list-toolbar');
    expect(appPageStyles).toMatch(/\.ap-section-back\s*\{[^}]*position:\s*sticky;[^}]*inset-block-start:\s*calc\(var\(--tg-topbar-h\)\s*\+\s*1px\)/u);
    expect(appPageStyles).toMatch(/\.ap-section-back\s*\{[^}]*background:\s*var\(--tg-bg\)/u);
  });

  test("version maintenance uses concise native disclosures and keeps change review in place", () => {
    expect(version).toContain('data-testid="app-current-version-target"');
    expect(version).toContain('t("app.version.reviewUpdate")');
    expect(version.match(/<details[\s\S]{0,120}class="ap-subsection ap-version-disclosure"/gu)).toHaveLength(3);
    expect(version).toContain('onClick={() => props.onRollback(version.id)}');
    expect(version).toContain('if (ref) props.onUpdate(ref);');
  });

  test("app history passes only a literal origin hint and RunView derives its history return from the Run", () => {
    expect(history).toContain('?from=app-history`');
    const run = read("views/runs/RunView.tsx");
    expect(run).toContain('origins.length === 1 && origins[0] === "app-history"');
    expect(run).toContain('appPageHref(id, fromAppHistory() ? "history" : undefined)');
    expect(run).toContain('t(fromAppHistory() ? "run.backToAppHistory" : "run.backToApp")');
    expect(run).toContain('t("run.diagnostics.logs")');
  });

  test("links render the server's per-app projection without the retired Workspace graph", () => {
    for (const retired of ["getWorkspaceGraph", "linkedApps"]) {
      expect({ retired, found: allAppSources.includes(retired) }).toEqual({ retired, found: false });
    }
    expect(workspace).toContain("<AppLinkedSection");
    expect(linked).toContain("props.app.links.uses");
    expect(linked).toContain("props.app.links.usedBy");
    expect(linked).toContain('testId="app-linked"');
    expect(linked).toContain('props.app.incomplete?.includes("links")');
    expect(linked).toContain('t("app.links.unreadable")');
    expect(linked).toContain("props.app.links.offerUnavailable");
  });

  test("the provider decides pending links in place and the consumer sees whose approval it waits for", () => {
    expect(linked).toContain('row.canApprove === true');
    expect(linked).toContain('decideInterfaceLink(providerCapsuleId, linkId, decision, row.generation, scope)');
    expect(linked).toContain('t("app.links.approve")');
    expect(linked).toContain('t("app.links.decline")');
    expect(linked).toContain('t("app.links.waitingFor", { name: name(row) })');
    expect(linked).toContain("interfacePermissionList(row.permissions)");
    expect(linked).not.toContain('row.permissions.join(", ")');
  });

  test("state, problems, screens and history come from the server's per-app reads", () => {
    expect(reads).toContain("getCapsuleApp(id, options)");
    expect(reads).toContain("const options = readOptions(id, refetching)");
    expect(reads).toContain("(options.isCurrent?.() ?? true)");
    expect(workspace).toMatch(/listCapsuleRuns\(id, \{\s+limit: APP_HISTORY_PAGE_SIZE, types: APP_HISTORY_RUN_TYPES,/u);
    expect(page).toContain("data-app-state={view().state}");
    expect(page).toContain("t(appStateSentence(view()))");
    // No Workspace-wide window decides anything on this page any more.
    for (const banned of [
      "listRuns(",
      "listActivity(",
      "listAuthorizedUiSurfaces(",
      "listInterfaceMaterializationFailures(",
      "isCapsuleRuntimeOpenable(",
      "appState(",
      "latestFailedRun(",
      "APP_RUN_LOOKUP_LIMIT",
    ]) {
      expect({ banned, found: allAppSources.includes(banned) }).toEqual({ banned, found: false });
    }
  });

  test("history pages through the app's own Runs with Show more", () => {
    expect(workspace).toContain("const historyCursor = () =>");
    expect(workspace).toMatch(/cursor,\s+types: APP_HISTORY_RUN_TYPES,/u);
    expect(workspace).toContain("hasMore={historyCursor() !== undefined}");
    expect(history).toContain('t("app.history.more")');
    expect(history).toContain("<PolicyReasonList reasons={reasons()} title={false}");
  });

  test("a part the server could not read says so instead of showing nothing", () => {
    expect(page).toContain('appViewIncomplete(view(), "screens")');
    expect(page).toContain('t("app.incomplete.screens")');
    expect(page).toContain('appViewIncomplete(view(), "display")');
    expect(workspace).toContain('versionIncomplete={appViewIncomplete(view(), "version")}');
    expect(version).toContain('t("app.incomplete.version")');
    expect(attention).toContain('appViewIncomplete(app(), "screen_problems")');
  });

  test("every change is reviewed in place and applies only from the explicit click", () => {
    // Update, version, rollback, settings, retry, continue and uninstall-now
    // all open the shared review; nothing navigates to the run page to apply.
    expect(reviewPanel).toContain("<InstallExecution");
    expect(reviewPanel).toContain("purpose={active().purpose}");
    const heldRemovalDetails = reviewPanel.match(/  const heldRemovalDetails = [\s\S]*?\n  \};/u)?.[0];
    expect(heldRemovalDetails).toContain("isUninstallReviewHeld(");
    expect(heldRemovalDetails).toContain('if (canOpen()) ctrl.navigate(`/runs/${encodeURIComponent(held.planRunId)}`)');
    const checkReservedReview = uninstallActions.match(/export async function executeCheckReservedRemovalReview\([\s\S]*?\): Promise<void> \{[\s\S]*?\n\}/u)?.[0];
    expect(checkReservedReview).toContain('getRun(receipt.planRunId, { cache: "no-store", isCurrent })');
    expect(checkReservedReview).toContain('input.navigate(`/runs/${encodeURIComponent(run.id)}`)');
    const reviewAndManageSources = [page, workspace, reviewPanel, danger, uninstallActions, secondaryActions].join("\n");
    expect(
      reviewAndManageSources.replace(heldRemovalDetails!, "").replace(checkReservedReview!, ""),
    ).not.toMatch(/navigate\(`\/runs\//u);
    expect(allAppSources).not.toContain("auto=update");
    expect(allAppSources).not.toContain("autoApply");
    const uninstallReceipt = uninstallActions.match(/function resolveImmediateUninstallKey[\s\S]*?\n\}/u)?.[0];
    expect(uninstallReceipt).toContain("readonly scope: string; readonly key: string");
    expect(uninstallReceipt).toContain("sessionStorage.setItem(storageKey, JSON.stringify(immediateUninstallAttempt))");
    expect(allAppSources.replace(uninstallReceipt!, "")).not.toContain("sessionStorage");
    expect(allAppSources).not.toContain("createApplyRun");
    expect(allAppSources).not.toContain("approveRun");
    // The shared review applies from its explicit Allow click, plus an install-only
    // click-armed auto-apply path that installed app pages never arm.
    expect([...execution.matchAll(/void install\(\)/gu)]).toHaveLength(2);
    expect(execution).toContain("onClick={() => void install()}");
    expect(execution).toContain("if (!props.autoApplyArmed || !isInstall()) return;");
    for (const key of ["app.review.allowUpdate", "app.review.allowApply", "app.review.allowUninstall"]) {
      expect(execution).toContain(`"${key}"`);
    }
  });

  test("every primary action the server names maps to an in-page flow", () => {
    // The mapping itself is lib/app-page.ts appPrimaryStep (behavior-tested);
    // the workspace runs one handler per step.
    const run = workspace.slice(workspace.indexOf("const runPrimary = (view: CapsuleAppView) =>"), workspace.indexOf("const primaryOpenInPlace"));
    expect(run).toContain("const step = appPrimaryStep(view);");
    for (const kind of [
      "show_created",
      "review",
      "retry",
      "retry_screen",
      "fix_connection",
      "continue_install",
      "cancel_uninstall",
      "uninstall_now",
    ]) {
      expect(run).toContain(`case "${kind}":`);
    }
    expect(run).toContain("openRunReview(step.runId, step.runType)");
    // Open shows every screen; Install again goes to the app's install page.
    expect(page).toContain('<Match when={view().primaryAction === "open" && screens().length > 0}>');
    expect(page).toMatch(/<OpenAppButton\s+surfaces=\{screens\(\)\}/u);
    // Screens the server still lists stay openable as a secondary action
    // while another action is primary (an app needing attention may still
    // serve its last successful version), except while it is removed.
    expect(page).toMatch(/<OpenAppButton\s+surfaces=\{screens\(\)\}\s+appName=\{displayName\(\)\}\s+variant="secondary"/u);
    const secondary = page.slice(page.indexOf("const secondaryScreens = "), page.indexOf("const sectionVisible = "));
    expect(secondary).toContain('view.primaryAction !== "open" && screens().length > 0');
    expect(secondary).toContain('view.state !== "uninstalling" && view.state !== "uninstalled"');
    expect(page).toContain('<Match when={view().primaryAction === "reinstall"}>');
    expect(page).toContain("href={reinstallLink(view())}");
    // App settings can change the binding only outside a scheduled uninstall.
    const fixConnection = workspace.slice(workspace.indexOf("const fixConnection = () =>"), workspace.indexOf("// --- uninstall"));
    expect(fixConnection).toContain('if (managed() && !app()?.uninstall.scheduled) openSection("connections");');
    expect(fixConnection).toContain('else navigate("/connections");');
    // In-progress work the server reports is followed in place, never applied.
    expect(workspace).toContain("auto: true,");
    expect(workspace).toContain("dismissedRuns.has(target.runId)");
    expect(workspace).toContain('cause.code === "revision_plan_reconcile_timeout" ? pendingRevision()?.planRunId');
    expect(workspace).toContain("previous?.revisionTimeoutRunId === target.runId ? undefined : previous");
  });

  test("version changes keep one idempotency key per requested ref", () => {
    expect(workspace).toContain("defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, undefined, revisionAttemptScope)");
    expect(workspace).toContain("currentRevisionExecutionConsent(isCurrent, inlineOffer)");
    expect(workspace).toMatch(/versionPlanApi\.planRevision\(capsuleId\(\), ref, isCurrent,\s*customerExecutionConsent, operatorRevisionReview\)/u);
    expect(workspace).toContain('reviewExecution("rollback", capsuleId(), isCurrent');
    expect(workspace).toContain("planRollbackFromHistory(stateVersionId, isCurrent, currentStateId, undefined, approvalHeader)");
    expect(version).toContain('t("app.version.rollback")');
    expect(version).toContain('t("app.version.pinReview")');
    expect(version).toContain("props.version.autoUpdate === true");
    expect(version).toContain("props.version.updateAvailable || props.version.stale");
  });

  test("pinned refs cannot offer automatic tracking, but an enabled setting can be turned off", () => {
    expect(version).toContain("[version.current?.ref, version.repository?.defaultRef]");
    expect(version).toContain("IMMUTABLE_GIT_COMMIT.test(ref)");
    expect(version).toContain("props.version.autoUpdate !== true &&");
    expect(version).toContain("pinnedVersionRef() || props.operatorApprovalRequired === true");
    expect(version).toContain("disabled={autoUpdateBlocked()}");
    expect(version).toContain("props.onAutoUpdate(enabled)");
    expect(version).toContain('data-testid="app-pinned-version-manual-updates"');
    expect(version).not.toContain("IMMUTABLE_GIT_COMMIT.test(version.current?.commit)");
  });

  test("updates name a customer cloud, never a price, and retain the current review", () => {
    expect(version).toContain('{t("app.version.runnerDestination")}: <bdi>{destination()}</bdi>');
    expect(version).not.toMatch(/app\.version\.\w*(?:Cost|Price)/u);
    expect(workspace).toContain("const accepted = operator || await confirm({");
    expect(workspace).toContain("resolvePinnedStableRevisionTarget(version.repository.url, version.current.commit)");
    expect(workspace).toContain("currentRevisionExecutionConsent(isCurrent, inlineOffer)");
    expect(workspace).toMatch(/versionPlanApi\.planRevision\(capsuleId\(\), ref, isCurrent,\s*customerExecutionConsent, operatorRevisionReview\)/u);
  });

  test("settings send one reviewed configuration with the repository's screens unchanged", () => {
    expect(settings).toContain("createCapsuleConfigurationPlan(");
    expect(settings).toContain("configurationAttempt?.requestJson === requestJson");
    expect(settings).toContain("interfaceBlueprints: config.interfaceBlueprints ?? []");
    expect(settings).toContain("buildConfigVariablePatch(variableRows())");
    // Only user edits mark a row dirty; untouched rows are never written.
    expect(settings).toContain("{ ...row, ...patch, dirty: true, resetToDefault: false }");
    expect(settings).toContain("useBeforeLeave");
    // No Interface JSON editor and no raw provider alias fields.
    expect(settings).not.toContain("parseInterfaceBlueprintsJson");
    expect(settings).not.toContain("formatInterfaceBlueprintsJson");
    expect(settings).not.toContain("setInterfaceBlueprintsText");
    expect(settings).not.toMatch(/onInput=\{[^}]*(childAlias|rootAlias|moduleLocalName)/u);
    // One row per provider, connecting in place.
    expect(settings).toContain("<ConnectionCreateForm");
    expect(settings).toContain("restrictToInitialProvider");
    expect(settings).toContain("providerRowLabels(rows())");
  });

  test("every screen is reachable from Open", () => {
    expect(page).toContain("const screens = () => openableScreens(app()?.screens ?? []);");
    expect(ui).toContain("const others = () => props.surfaces.slice(1)");
    expect(ui).toContain('role="menuitem"');
    // Each screen opens along its route; the web (always, on a computer) in a new tab.
    expect(ui).toContain("const routeOf = (surface: OpenableScreen) => screenOpenRoute(props.capsuleId, surface);");
    expect(readFileSync(resolve(root, "lib/app-launch-link.ts"), "utf8")).toContain('return { href: route.href, target: "_blank", rel: "noreferrer noopener" };');
    expect(ui).toContain("{...openRouteAnchor(otherRoute())}");
  });

  test("problems are consolidated into at most one calm consumer banner with collapsed technical details", () => {
    expect(read("lib/app-page.ts")).toContain("const problem = primaryProblem(app);");
    for (const code of ["connection_unavailable", "policy_blocked", "run_failed", "capsule_error", "install_incomplete", "screen_unavailable"]) {
      expect(attention).toContain(`problem().code === "${code}"`);
    }
    expect(attention).toContain("runFailureHint(problem().errorCode)");
    // Raw server snake_case / messages never appear on the banner face;
    // execution details stay in a subtle collapsed disclosure.
    expect(attention).not.toContain('t("app.problem.serverSaid")');
    expect(attention).toContain('class="ap-problem-details"');
    expect(attention).toContain("consolidateAttentionProblems(");
    expect(attention).toContain("<Show when={leadCard()}>");
    expect(attention).toContain('data-testid="app-more-notices"');
    // A policy block names its structured reasons.
    expect(attention).toContain("<RunPolicyReasons runId={runId()} capsuleId={app().capsuleId} reportLoadFailure />");
    // Banner-owned actions (fix_connection, retry) render directly on the calm banner.
    expect(attention).toContain("BANNER_OWNED_PRIMARY_ACTIONS");
    expect(attention).toContain("isAppRemovalRun(problem.runType)");
    expect(attention).toContain("<For each={secondaryKeys()}>");
    // Screen recovery retries the exact failure the server named.
    expect(workspace).toContain("const failure = problem?.screenFailure;");
    expect(workspace).toContain("retryCapsuleInterfaceMaterializationFailure(forApp, failure.id, {");
    expect(attention).toContain("appUninstallBanner(app(), props.displayName)");
  });

  test("uninstall shows deletion and its destination in the same confirmation", () => {
    expect(uninstallActions).toContain("await readRemovalOffer(capsule, intent");
    expect(uninstallActions).not.toContain("withAppExecutionReview(");
    expect(uninstallActions).toContain("await abandonUnappliedCapsule(currentInst");
    expect(uninstallActions).toContain("deleteCapsule(inst.id, { isCurrent, approvalHeader: termsQuote.approvalHeader }");
    expect(uninstallActions).toContain("await cancelCapsuleUninstall(inst.id, uninstallId, scope);");
    for (const src of [page, workspace, danger, uninstallActions, reviewPanel]) {
      expect(src).not.toContain("dependencyWarning");
      expect(src).not.toContain("dependencyCheck");
      expect(src).not.toContain("usedByApps");
    }
    expect(danger).toContain("appUninstallImpactMessage(");
    expect(danger).toContain('t("app.uninstall.scheduleAfter", { days })');
    expect(uninstallActions).toContain('"app.uninstall.confirmWithoutGrace" : "app.uninstall.confirmGrace"');
    // Immediate, scheduled and force removal retain their destructive
    // confirmation. The review is read before the destructive prompt.
    const scheduleAction = uninstallActions.slice(
      uninstallActions.indexOf("export async function executeScheduleUninstall("),
      uninstallActions.indexOf("export async function executeForceRemoveCapsule("),
    );
    const forceAction = uninstallActions.slice(
      uninstallActions.indexOf("export async function executeForceRemoveCapsule("),
      uninstallActions.indexOf("export async function executeConfirmAndUninstall("),
    );
    expect(scheduleAction.match(/await ctx\.confirm\(/gu)).toHaveLength(1);
    expect(forceAction.match(/await ctx\.confirm\(/gu)).toHaveLength(1);
    expect(uninstallActions.match(/await ctx\.confirm\(/gu)).toHaveLength(3);
    expect(uninstallActions).toContain("danger: true,");
    expect(danger).toContain('class="ap-uninstall-schedule-disclosure"');
    expect(workspace).toContain("takosumiHomeToast");
    expect(reviewPanel).toContain("<AppUninstallFlow");
    const now = uninstallActions.slice(
      uninstallActions.indexOf("export async function executeConfirmAndUninstall("),
      uninstallActions.indexOf("export async function executeCheckReservedRemovalReview("),
    );
    expect(now.match(/await ctx\.confirm\(/gu)).toHaveLength(1);
    expect(now).toContain('"uninstall",');
    for (const action of [scheduleAction, now]) {
      expect(action).toContain("await removalTerms(");
      expect(action.indexOf("await removalTerms(")).toBeLessThan(action.indexOf("await ctx.confirm("));
      expect(action).toContain("termsQuote.destination");
      expect(action).toContain("!sameRemoval(ctx, selection, view)");
    }
    expect(now).toContain('action: "remove-now", idempotencyKey');
    expect(now).toContain("immediate: true, idempotencyKey, isCurrent, approvalHeader: termsQuote.approvalHeader,");
    expect(now).toContain("isCurrent,");
    expect(now).toContain("restartable: false");
    // Re-reads fresh state after confirm() and routes non-owner ?action=uninstall cleanly to Overview.
    expect(now).toContain("const currentInst = ctx.capsule();");
    expect(now).toContain("const currentView = ctx.app();");
    expect(workspace).toContain('navigate(appPageHref(capsuleId(), isOwner() ? "danger" : undefined)');
    // Seamless 2-step uninstall flow fails closed when policy is not passing and handles indeterminate apply safely.
    expect(uninstallFlow).toContain('latest.status === "waiting_approval" && latest.policyStatus === "pass"');
    expect(uninstallFlow).toContain("isUninstallPolicyBlocked(runLatest())");
    expect(uninstallFlow).toContain("<Match when={props.blockedReason}>");
    expect(uninstallFlow).toContain("approveRun(");
    expect(uninstallFlow).toContain("createApplyRun(");
    expect(uninstallFlow).toContain("ControlApiIndeterminateError");
    expect(uninstallFlow).toContain("recoverApplyRun(");
    expect(uninstallFlow).toContain("<RunPolicyReasons");
    expect(uninstallFlow).toContain("props.uninstallConnectionRecovery");
    expect(execution).toContain("// Approving a removal starts removing live resources: never one click.");
  });

  test("what it created stays readable: no raw ids, addresses or export", () => {
    expect(created).toContain("groupInventoryResources(");
    expect(created).not.toContain("stateVersionId");
    expect(created).not.toContain("applyRunId");
    expect(created).not.toContain("planRunId");
    expect(created).not.toContain(".address");
    expect(created).toContain('cost().kind === "unavailable"');
    expect(allAppSources).not.toContain("createCapsuleBackup");
  });

  test("history shows the clock next to the relative date and links the entire event", () => {
    expect(ui).toContain("title={formatDateTime(props.iso)}");
    expect(ui).toContain("relativeTime(props.iso)");
    expect(history).toContain("<RelativeTime iso={event.at} />");
    expect(history).toContain("clock().format(timestamp)");
    expect(history).not.toContain("aria-describedby");
    expect(history).toContain('class="ap-history-event"');
    expect(history).toContain("href={`/runs/${encodeURIComponent(event.runId)}?from=app-history`}");
  });

  test("a returned settings Plan releases its key and marks the form clean", () => {
    // Settings: the key is released and the form is clean once the Plan exists.
    const create = settings.slice(settings.indexOf("const create = async (isCurrent"), settings.indexOf("return result.configurationPlan.planRunId;"));
    expect(create).toContain("configurationAttempt = undefined");
    expect(create).toContain("setBindingsDirty(false)");
    expect(create).toContain(".filter((row) => !row.deleted)");
    expect(create).toContain("dirty: false, resetToDefault: false");
    // An unapplied settings review re-reads the form from what the app runs.
    expect(workspace).toContain('if (active.section === "settings") setSettingsSeed((value) => value + 1);');
    expect(settings).toContain("[currentRead, () => props.seed]");
  });

  test("continuing an install advances the attempt that owns the app instead of planning beside it", () => {
    const continueInstall = workspace.slice(workspace.indexOf("const continueInstall = () =>"), workspace.indexOf("const continueRevision ="));
    expect(continueInstall).toContain("const attempt = app()?.progress.installPlanId;");
    expect(continueInstall).toContain("await advanceGitInstallPlan(attempt, { isCurrent, expectedCapsuleId: capsuleId() })");
    // An install that waits for the person continues on its own install page,
    // which only whoever started it can answer.
    expect(continueInstall).toContain("navigate(installAttemptHref(attempt));");
    expect(continueInstall).toContain("advanced.installPlan.createdBy !== props.principalId");
    expect(continueInstall).toContain('throw new Error(t("app.problem.installNeedsInput"));');
    expect(continueInstall).toContain("if (!attempt) {");
    expect(continueInstall).toContain('reviewExecution("plan", capsuleId(), isCurrent');
    expect(continueInstall).toContain("planCapsule(capsuleId(), { isCurrent, approvalHeader })");
  });

  test("a stalled version change is continued through its own coordinator; updates wait while one is under way", () => {
    const continueRevision = workspace.slice(workspace.indexOf("const continueRevision = (revisionPlanId: string) =>"), workspace.indexOf("const screenRecoveryScope ="));
    // A continued revision that settles without a Plan (for example already
    // current) reports its own diagnostic, not a generic "not started".
    expect(continueRevision).toContain("const response = await advanceGitRevisionPlan(revisionPlanId, { isCurrent, expectedCapsuleId: forCapsule, onProgress: observeRevision(isCurrent) });");
    expect(continueRevision).toContain('response.nextAction === "none" && plan.phase === "failed"');
    expect(continueRevision).toContain("return requireReviewableRevisionPlan(response).revisionPlan.planRunId;");
    expect(continueRevision).toContain('"update",');
    expect(attention).toContain("props.actions.continueRevision(revisionPlanId())");
    // Continuing a stopped one waits too while another change is under way
    // or waiting for review.
    expect(attention).toContain("const revisionWaits = () => appVersionChangeBusy(app());");
    expect(attention).toContain('disabled={(props.busy && props.startingAction !== "continue_revision") || revisionWaits()}');
    // Update, check, choose a version and go back all wait.
    expect(workspace).toContain("reviewBusy={reviewBusy() || versionChangeBusy(view())}");
    // Settings wait too, and say why: a settings change beside a running or
    // pending version change would make that change fail when applied.
    expect(workspace).toContain("reviewBusy={reviewBusy() || versionChangeBusy(view()) || Boolean(view().progress.revisionPlanId) ||");
    expect(workspace.split("reviewBusy={reviewBusy() || versionChangeBusy(view())}").length).toBe(2);
    expect(workspace).toContain("existingChange={Boolean(view().progress.run || view().progress.review || view().progress.revisionPreparing ||");
    expect(version.split("<Show when={!props.existingChange}>").length - 1).toBe(2);
    expect(version).toContain('t("app.version.checkProgress")');
    expect(version).not.toContain('status() === "preparing"');
    expect(workspace).toContain("changeWaits={!reviewBusy() && versionChangeBusy(view())}");
    expect(settings).toContain('t("app.settings.changeWaits")');
    expect(page).toContain('view.state === "installed" && !versionChangeBusy(view);');
    // An attempt waiting for input says whose input it needs.
    expect(attention).toContain('who() === "viewer" ? t("app.progress.awaitingYourInput") : t("app.progress.awaitingStarterInput")');
    // Only the person who started it gets a way to its install page.
    expect(attention).toContain('if (awaitingInput() !== "viewer" || !attempt) return undefined;');
    expect(attention).toContain("return installAttemptHref(attempt);");
  });

  test("a re-plan of the installed version is labelled as such, not as a retry of the failed change", () => {
    expect(workspace).toContain('return preview?.kind === "installed" && !preview.recorded');
    expect(workspace).toContain('if (!primaryProblem(view)?.runId) return "app.problem.retryInstalled";');
    expect(attention).toContain('!problem.runId && app().applied ? "app.problem.retryInstalled" : "app.problem.retry"');
  });

  test("try again repeats the failed change the way the run page does, or the installed version as configured", () => {
    expect(workspace).toContain("const fresh = await getCapsule(run.capsuleId, { isCurrent });");
    expect(workspace).toContain("retryPlanForRun(run, fresh, retryApi, isCurrent, { confirm },");
    expect(workspace).toContain('shownOffer ? { kind: "revision", ref: shownOffer.ref } : undefined');
    // A version retry must still compare the refreshed app and ref and
    // use this page's idempotent path with only the terms actually shown.
    expect(workspace).toContain("shownOffer.runId !== runId || run.id !== runId || shownOffer.ref !== ref");
    expect(workspace).toContain("!matchesRetry(shownOffer, fresh)");
    expect(workspace).toContain("return await createRevisionRun(ref, current, shownOffer?.destination);");
    // A problem that names no run re-plans the installed version (never the
    // Source's default ref); only an unapplied app plans its saved settings.
    expect(workspace).toContain("if (!applied()) {");
    expect(workspace).toContain('reviewExecution("plan", capsuleId(), isCurrent');
    expect(workspace).toContain("planCapsule(capsuleId(), { isCurrent, approvalHeader })");
    expect(workspace).toContain('reviewExecution("rollback", capsuleId(), isCurrent');
    expect(workspace).toContain("versionPlanApi.planRollback(installed, isCurrent, undefined, undefined, approvalHeader)");
    expect(workspace).toContain('const purpose: ReviewPurpose = removal ? "uninstall" : applied() ? "apply" : "install";');
    // The installed ref never falls back to the Source's default ref.
    expect(workspace).toContain("const currentRef = () => appInstalledRef(app(), capsule());");
    expect(page).not.toContain("version.repository?.defaultRef");
    expect(workspace).not.toContain("version.repository?.defaultRef");
  });

  test("another app never shows this app's review, notices or reads", () => {
    // The route mounts a fresh page per app.
    expect(route).toContain("<Show when={params.id ?? \"\"} keyed>");
    // Defense in depth inside the page & workspace.
    expect(workspace).toContain("const forCapsule = capsuleId();");
    expect(workspace).toContain("const isCurrent = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === forCapsule &&");
    expect(page).toContain("const ownsPage = () => !disposed && (props.routeIsCurrent?.() ?? true)");
    expect(workspace).toContain("const ownsPage = () => !disposed && (props.routeIsCurrent?.() ?? true)");
    expect(workspace).toContain("if (!isCurrent()) return;");
    const guard = workspace.indexOf("() => [capsuleId(), props.accountId, props.principalId] as const,");
    expect(guard).toBeGreaterThan(-1);
    const reset = workspace.slice(guard, workspace.indexOf("{ defer: true }", guard));
    for (const signal of [
      "setReview(undefined)",
      "setStarting(undefined)",
      "setSectionError(undefined)",
      "setNotice(undefined)",
      "setOlderRuns(undefined)",
      "dismissedRuns.clear()",
    ]) {
      expect(reset).toContain(signal);
    }
  });

  test("settings read from the configuration the app runs, and an app without bindings can still change settings", () => {
    expect(workspace).toContain("bindings={isSettled(bindingSet) ? (settledValue(bindingSet)?.bindings ?? []) : undefined}");
    expect(workspace).toContain("capsuleInstallConfigId={inst().installConfigId}");
    expect(settings).toContain("props.installConfig.id === props.capsuleInstallConfigId");
    expect(settings).toContain("!props.installConfigLoading &&");
    expect(settings).toContain("!props.changeWaits && props.accessKnown !== false");
    expect(settings).toContain("currentRead()?.bindings && dirty() && !conflicts()");
    expect(settings).toContain('{t("app.settings.review")}');
  });

  test("Wave 6B: attention and recovery sections are lazy-loaded only when needed, management rows intent-preload, and history initial load reuses recent shared auth probe", () => {
    expect(page).not.toContain('import AppAttentionSection from "./AppAttentionSection.tsx"');
    expect(page).not.toContain('import AppUninstallConnectionRecovery from "./AppUninstallConnectionRecovery.tsx"');
    expect(workspace).not.toContain('import AppAttentionSection from "./AppAttentionSection.tsx"');
    expect(workspace).not.toContain('import AppUninstallConnectionRecovery from "./AppUninstallConnectionRecovery.tsx"');
    expect(workspace).toContain('const AppAttentionSection = lazy(routeModule(() => import("./AppAttentionSection.tsx"), loadRunReviewMessages));');
    expect(workspace).toContain('const AppUninstallConnectionRecovery = lazy(routeModule(() => import("./AppUninstallConnectionRecovery.tsx")));');
    expect(workspace).toContain("export function hasAttentionContent(");
    expect(workspace).toContain("<Show when={showAttention()}>");
    expect(workspace).toContain("AppAttentionSection.preload()");
    expect(workspace).toContain("AppUninstallConnectionRecovery.preload()");
    expect(page).toContain("onPreload={() => preloadAppPane(section)}");
    expect(workspace).toContain("reuseRecentSharedAuthProbe: !refetching,");
    expect(ui).toContain("readonly onPreload?: () => void;");
    expect(ui).toContain("onPointerEnter={preload}");
    expect(ui).toContain("onFocus={preload}");
    expect(ui).toContain("onTouchStart={preload}");

    // Behavioral check on the actual hasAttentionContent predicate: healthy apps stay false.
    const fnStart = workspace.indexOf("export function hasAttentionContent(");
    const fnEnd = workspace.indexOf("\nfunction scrollToSection(", fnStart);
    expect(fnStart).toBeGreaterThan(0);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const transpiled = new Bun.Transpiler({
      loader: "ts",
      target: "bun",
    }).transformSync(workspace.slice(fnStart, fnEnd).replace("export function", "function"));
    const hasAttentionContent = new Function(
      "appUninstallFailure",
      "consolidateAttentionProblems",
      "appViewIncomplete",
      "isAppRemovalRun",
      `${transpiled}; return hasAttentionContent;`,
    )(
      appUninstallFailure,
      consolidateAttentionProblems,
      appViewIncomplete,
      isAppRemovalRun,
    ) as (input: {
      readonly app: CapsuleAppView;
      readonly canUninstall?: boolean;
      readonly reviewRunId?: string;
      readonly error?: string;
      readonly notice?: string;
    }) => boolean;

    const healthy: CapsuleAppView = {
      kind: "takosumi.capsule-app@v1",
      capsuleId: "cap_healthy",
      workspaceId: "ws_1",
      applied: true,
      state: "installed",
      primaryAction: "open",
      problems: [],
      screens: [],
      version: {},
      progress: {},
      uninstall: { mode: "none", graceDays: 0, impact: { usedBy: [] } },
    } as unknown as CapsuleAppView;

    expect(hasAttentionContent({ app: healthy, canUninstall: true })).toBe(false);
    expect(hasAttentionContent({ app: { ...healthy, state: "uninstalled", problems: [{ code: "capsule_error", severity: "error" }] }, error: "err" })).toBe(false);
    expect(hasAttentionContent({ app: { ...healthy, problems: [{ code: "connection_unavailable", severity: "error" }] } })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, uninstall: { ...healthy.uninstall, scheduled: { id: "u1", phase: "scheduled", cancellable: true } as never } } })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, incomplete: ["screen_problems"] } })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, progress: { revisionPreparing: true } } })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, progress: { revisionPlanId: "rp_1" } } })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, progress: { installPlanAwaitingInput: "viewer" } } })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, progress: { review: { runId: "r1", runType: "plan" } } }, canUninstall: false })).toBe(true);
    expect(hasAttentionContent({ app: { ...healthy, progress: { review: { runId: "r1", runType: "destroy_plan" } } }, canUninstall: false })).toBe(false);
    expect(hasAttentionContent({ app: healthy, reviewRunId: "run_active" })).toBe(true);
    expect(hasAttentionContent({ app: healthy, error: "something failed" })).toBe(true);
    expect(hasAttentionContent({ app: healthy, notice: "saved" })).toBe(true);
  });

  test("Wave 8C: AppManagePage & AppManageWorkspace lazy-split review & danger controllers under ErrorBoundary, preload on online intent, and drop control-api barrel & install drag", () => {
    const appDir = resolve(root, "views/app");
    const appFiles = readdirSync(appDir).filter((file) => /\.(ts|tsx)$/u.test(file));
    for (const file of appFiles) {
      const src = read(`views/app/${file}`);
      expect({ file, hasBarrel: src.includes('from "../../lib/control-api.ts"') }).toEqual({
        file,
        hasBarrel: false,
      });
    }
    for (const src of [page, workspace]) {
      expect(src).not.toContain('from "../../lib/control-api-install.ts"');
      expect(src).not.toContain('from "../../lib/control-api-connections.ts"');
      expect(src).not.toContain('from "../../lib/app-hosted-resources.ts"');
      expect(src).not.toContain('from "solid-js/store"');
      expect(src).not.toContain('from "../../lib/git-revision-plan.ts"');
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/run-retry\.ts"/mu);
    }
    expect(page).toContain('const loadDangerBundle = routeModule(() => import("./AppDangerSection.tsx"), loadManageMessages);');
    expect(workspace).toContain('const loadSecondaryActions = routeModule(() => import("./app-secondary-actions.ts"));');
    expect(workspace).toContain('const loadConnectionsReadApi = routeModule(() => import("../../lib/control-api-connections-read.ts"));');
    expect(page).toContain('const loadCreatedSection = routeModule(() => import("./AppCreatedSection.tsx"), loadManageMessages);');
    expect(workspace).toContain('const AppReviewPanel = lazy(routeModule(() => import("./AppReviewPanel.tsx"), loadRunReviewMessages));');
    expect(page).toContain("const AppDangerSection = lazy(loadDangerBundle);");
    expect(page).toContain("function preloadOnline(");
    expect(page).toContain("const preloadUninstallIntent = () =>");
    expect(page).toContain("const preloadVersionReviewIntent = () =>");
    expect(page.match(/<ErrorBoundary\b/gu)?.length).toBeGreaterThanOrEqual(1);
    expect(workspace.match(/<ErrorBoundary\b/gu)?.length).toBeGreaterThanOrEqual(3);
    expect(reviewPanel.match(/<ErrorBoundary\b/gu)?.length).toBeGreaterThanOrEqual(3);
    expect(danger.match(/<ErrorBoundary\b/gu)?.length).toBeGreaterThanOrEqual(1);
    // Shared offline/stale-asset recovery + review close unlock + synchronous #app-review + pane isolation.
    const lazyError = read("components/LazySectionError.tsx");
    expect(lazyError).toContain("createOfflineState()");
    expect(lazyError).toContain("error instanceof OfflineRouteError");
    expect(lazyError).toContain("failedRouteModule(props.error)");
    expect(lazyError).toContain("isLikelyStaleAssetError(props.error)");
    expect(lazyError).toContain("if (!unrequested && !staleAsset) throw props.error;");
    expect(lazyError).toContain("reloadDashboard(props.error)");
    expect(lazyError).toContain("checkingDashboardAsset(props.error)");
    expect(lazyError).toContain("cancelDashboardRecovery(props.error)");
    expect(lazyError).toContain("<Show when={!staleAsset}>");
    expect(lazyError).toContain("console.error(");
    expect(lazyError).toContain('t("app.settings.leaveConfirm.title")');
    expect(page).toContain("<LazySectionError");
    expect(workspace).toContain("<LazySectionError");
    expect(reviewPanel).toContain("<LazySectionError");
    expect(danger).toContain("<LazySectionError");
    expect(workspace).toContain('id="app-review"');
    expect(reviewPanel).not.toContain('id="app-review"');
    expect(workspace).toContain('<div hidden={!sectionVisible("attention")}>');
    expect(workspace).toContain('(waitingForCode() !== "danger" || canShowUninstallAction())');
    expect(workspace).toContain("if (ids.size > 0) return JSON.stringify([source, [...ids].sort()]);");
    expect(page).toContain('document.createElement("canvas")');
    expect(secondaryActions).not.toContain("executeAddReadableShortcutIcon");
    expect(secondaryActions).not.toContain("buildSnapshotIds");
    // wave-a.css stays exclusively inside AppUninstallConnectionRecovery.tsx.
    for (const file of appFiles) {
      const src = read(`views/app/${file}`);
      expect({ file, importsWaveA: src.includes("wave-a.css") }).toEqual({
        file,
        importsWaveA: file === "AppUninstallConnectionRecovery.tsx",
      });
    }
  });
});
