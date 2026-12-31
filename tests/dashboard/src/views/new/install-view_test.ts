/**
 * Structural invariants of the attempt-driven install page (TASK-0115). The
 * behavior of each state lives in install-attempt_test.ts and the
 * controller's requests in install-attempt-controller_test.ts; these checks
 * pin what must never come back into the page's sources.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../../");
const read = (path: string): string =>
  readFileSync(resolve(root, path), "utf8");
const storeView = read("dashboard/src/views/new/InstallView.tsx");
const storePage = read("dashboard/src/views/new/StorePage.tsx");
const gitView = read("dashboard/src/views/new/GitInstallPage.tsx");
const appView = read("dashboard/src/views/new/AppInstallPage.tsx");
const runnerView = read("dashboard/src/views/new/InstallAttemptRunner.tsx");
const route = read("dashboard/src/views/new/install-route.ts");
const draftHistory = read("dashboard/src/views/new/install-draft-history.ts");
const legacyCleanupIdx = route.indexOf("const LEGACY_STORE_INSTALL_KEY_RE =");
const routeWithoutLegacyCleanup = legacyCleanupIdx >= 0 ? route.slice(0, legacyCleanupIdx) : route;
const legacyCleanupSlice = legacyCleanupIdx >= 0 ? route.slice(legacyCleanupIdx) : "";
const view = [storeView, storePage, gitView, routeWithoutLegacyCleanup, draftHistory, appView, runnerView].join("\n");
const sheet = read("dashboard/src/views/new/InstallSheet.tsx");
const controller = read("dashboard/src/views/new/use-install-attempt.ts");
const state = read("dashboard/src/views/new/install-attempt.ts");
const urlState = read("dashboard/src/views/new/install-attempt-url.ts");
const pageSources = [view, sheet, controller, state];

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThanOrEqual(0);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe("attempt-driven install page", () => {
  test("routes every install entry to the one /new view", () => {
    const router = read("dashboard/src/index.tsx");
    expect(router).toMatch(
      /const InstallView = lazy\(\s*routeModule\([\s\S]*?import\("\.\/views\/new\/InstallView\.tsx"\)/u,
    );
    expect(router).toContain('<Route path="/new" component={NewRoute} preload={preloadNewRoute} />');
    expect(router).toContain("<InstallView />");
    expect(router).toContain('<Route path="/install" component={InstallEntryRoute} />');
    expect(router).toContain('<Route path="/store" component={() => <RedirectWithQuery to="/new" />} />');
    expect(router).not.toContain("NewAppView");
  });

  test("opening a page creates nothing: an attempt starts only from Install or Start over", () => {
    // The only POST that creates an attempt…
    expect(controller.match(/createGitInstallAttempt\(/gu)).toHaveLength(1);
    const post = between(controller, "const postAttempt = async", "const adoptNewAttempt =");
    expect(post).toMatch(/createGitInstallAttempt\(workspaceId, request, key, \{\s*isCurrent,/u);
    // …is reached from the Install action, from starting over and from
    // preparing again after a change, nowhere else.
    expect(controller.match(/await postAttempt\(/gu)).toHaveLength(2);
    expect(controller.match(/await startWithReceipt\(/gu)).toHaveLength(2);
    expect(between(controller, "const startWithReceipt = async", "const start = async")).toContain("await postAttempt(");
    expect(between(controller, "const start = async", "const resume = () =>")).toContain("await startWithReceipt(");
    expect(between(controller, "const restart = async", "const reload = async")).toContain("await startWithReceipt(");
    expect(between(controller, "const replan = async", "// A complete sheet is confirmed")).toContain("await postAttempt(");
    // Preparing again runs for an out-of-date Plan (once per edit, never
    // while typing or with an invalid name), from Continue after it failed,
    // and from Start over with the answers kept.
    const replanEffect = between(controller, "// An out-of-date Plan is prepared again", "// Preparing again ends");
    expect(replanEffect).toContain("if (!outdated() || locked() || replanStalled() || paidReplacementPending() || customerReplacementPending()) return;");
    expect(replanEffect).toContain("editing() || nameInvalid() || version <= replannedVersion");
    expect(replanEffect).toContain("void replan();");
    const resume = between(controller, "const resume = () =>", "/** One PATCH");
    expect(resume.match(/void replan\(\)/gu)).toHaveLength(2);
    const restart = between(controller, "const restart = async", "const reload = async");
    expect(restart).toContain('current.installPlan.runnerComputeProvider === "operator" && !executionReview');
    expect(restart).toContain('current.installPlan.customerApprovalRequired && !customerExecutionConsent');
    expect(restart).toContain("if (sheet()) return await replan(false, executionReview, customerExecutionConsent);");
    const submitInstall = between(controller, "const submitInstall = async", "const disarmAutoApply =");
    expect(submitInstall).toContain("if (nameInvalid()) return;");
    expect(submitInstall).toContain("if (outdated()) {");
    expect(submitInstall).toContain("void replan();");
    expect(submitInstall.indexOf("if (outdated())")).toBeLessThan(submitInstall.indexOf('current?.userAction.kind === "provide_inputs"'));
    expect(controller.match(/void replan\(\)/gu)).toHaveLength(4);
    expect(appView).toContain("void attempt.start(");
    expect(appView.match(/attempt\.start\(/gu)).toHaveLength(1);
    expect(runnerView).toContain("void attempt.start(");
    expect(runnerView.match(/attempt\.start\(/gu)).toHaveLength(1);
    // Starting an install never creates a Workspace as a side effect.
    expect(controller).not.toContain("createWorkspace");
    expect(controller).not.toContain("ensureWorkspace");
  });

  test("opening Store detail transfers only inventory and clears legacy receipts", () => {
    const store = storePage;
    expect(storeView).toContain('import("./StorePage.tsx")');
    expect(storeView).toContain('import("./AppInstallPage.tsx")');
    expect(storeView).not.toContain("useInstallAttempt(");
    expect(appView).not.toContain("useInstallAttempt(");
    expect(runnerView).toContain("useInstallAttempt(");
    expect(store).toContain("clearLegacyStoreInstallReceipts()");
    expect(store).not.toContain("onConfigure=");
    expect(store).toContain("onSelectListing={choose}");
    expect(store).not.toContain("pendingStorePreparation");
    expect(store).not.toContain("hasStoreReceipt");
    expect(store).not.toContain("store-attempt-choices");
    expect(view).not.toContain("pendingStorePreparation");
    expect(view).not.toContain("retainStoreInstallReceipt");
    expect(view).not.toContain("readStoreInstallReceipts");
    expect(view).toContain("clearLegacyStoreInstallReceipts()");
    // Navigation may carry an inventory snapshot, never an install command.
    expect(view).toContain("let pendingStoreInstalledProjection:");
    expect(view).not.toContain("pendingStoreDirectInstall");
    expect(store).not.toContain("entryDirectInstall");
    expect(view).not.toContain("localStorage");
    expect(view).not.toContain("sessionStorage");
    // The co-located legacy cleanup helper may only remove legacy receipt keys, never read/write.
    expect(legacyCleanupSlice).toContain("export function clearLegacyStoreInstallReceipts(");
    expect(legacyCleanupSlice).toContain("target.removeItem(key)");
    expect(legacyCleanupSlice).not.toContain("setItem");
    expect(legacyCleanupSlice).not.toContain("getItem");
  });

  test("browser auto-apply needs a fresh click and is disarmed by a server handoff", () => {
    for (const source of pageSources) {
      expect(source).not.toContain("createApplyRun");
      expect(source).not.toContain("approveRun");
      expect(source).not.toMatch(/auto=/u);
    }
    // `autoApplyArmed` is strictly an in-memory Solid signal in the controller.
    expect(controller).toContain("const [autoApplyArmed, setAutoApplyArmed] = createSignal(false);");
    expect(sheet).toContain("<InstallExecution");
    const execution = read("dashboard/src/views/new/InstallExecution.tsx");
    const install = between(execution, "const install = async", "const costIsBlocked =");
    expect(install).toContain("createApplyRun(plan,");
    expect(install).toContain("plan.id !== runId()");
    expect(install).toContain("!canApplyWithCost()");
    expect(install).toContain("applying() || discarding() || applyUnconfirmed()");
    expect(execution).toContain("readRunCost(() => getRunCostInfo(id, {");
    expect(execution).toContain("}), id, value);");
    expect(execution).toContain("preserveReview={isInstall() || Boolean(props.handoff)}");
    // Only a refusal appears. An estimate never becomes a price beside Install.
    expect(execution).toContain("<CostSummary state={state()} hideEstimate");
    expect(execution).toContain("read.cost.runId !== reviewedPlanRunId()");
    expect(execution).toContain("isRemoval() || (costState() !== undefined && !costIsBlocked())");
    expect(execution).toContain("disabled={applyUnconfirmed() || discarding() || !canApplyWithCost()");
    // An out-of-date Plan is never applied, nor approved.
    expect(install).toContain("if (props.blockedReason ||");
    expect(between(execution, "const approve = async", "const install = async")).toContain("if (props.blockedReason) return;");
    // Auto-apply requires click-armed state, non-destructive/non-replace, safe free cost, and no block.
    const autoApplyBlock = between(execution, "const autoApplyCandidate = () =>", "const discard = async");
    expect(autoApplyBlock).toContain("props.autoApplyArmed");
    expect(autoApplyBlock).toContain("!destructive()");
    expect(autoApplyBlock).toContain("!hasReplace()");
    expect(autoApplyBlock).toContain("!props.blockedReason");
    expect(autoApplyBlock).toContain("costSafeForAutoApply()");
    expect(autoApplyBlock).toContain("props.onAutoApplyDisarm?.()");
    // A failed Plan links to its run for the reason and logs, preserving App Handoff.
    expect(sheet).toContain("href={runDetailsHref(runId(), props.handoff)}");
    expect(sheet).toContain(
      "function runDetailsHref(runId: string, handoff?: AppHandoff): string {\n" +
        "  const path = `/runs/${encodeURIComponent(runId)}`;\n" +
        "  return appendAppHandoff(path, handoff) ?? path;\n" +
        "}",
    );
    expect(execution.match(/void install\(\)/gu)).toHaveLength(2);
    // Once an Apply started, the screen's answers are locked.
    expect(sheet).toContain("onApplyStarted={() => props.attempt.lockAnswers()}");
    expect(execution).toContain("if (hasSeenApply() || applying() || applyUnconfirmed()) props.onApplyStarted?.();");
    // Before the Plan, the next required input is announced; when paused at
    // provide_inputs a clear Install button lets the user submit immediately.
    const preview = between(sheet, "function PlanPreview(", "function PlanReview(");
    const progress = between(sheet, "function ProgressLine(", "function PlanPreview(");
    const inputHint = between(sheet, "function InputHint(", "function revealWhen(");
    expect(progress).toContain('role={kind() === "failed" ? "alert" : "status"}');
    expect(progress).toContain('testId="install-progress"');
    expect(inputHint).toContain("t(APPLY_WAIT_TEXT[state.applyBlock])");
    expect(inputHint).toContain('id={APPLY_REASON_ID} data-testid="install-apply-reason"');
    expect(inputHint).toContain('style={{ visibility: inputHint() ? "visible" : "hidden" }}');
    expect(preview).toContain('id="iv-background-note"');
    expect(preview).toContain("const handoff = () => canHandOffInstall(props.attempt.response(), props.attempt.drafts())");
    expect(preview).toContain("aria-describedby={installDescription()}");
    expect(preview).toContain("handoff() && view().readyToConfirm");
    expect(preview).toContain("connectionOrLink(block()) || showInlineHint()");
    expect(preview).toContain('[hint, preparedInstallerMcp() ? "iv-installer-mcp-plan-consent" : undefined,');
    expect(preview).toContain('customerApprovalScope() ? "iv-customer-plan-consent" : undefined]');
    expect(preview).toContain('.filter(Boolean).join(" ") || undefined');
    expect(preview).toContain('id="iv-installer-mcp-plan-consent"');
    expect(preview).toContain('? "iv-background-note"');
    expect(sheet).toContain("autoApplyArmed={!props.attempt.response()?.backgroundInstall && props.attempt.autoApplyArmed()}");
    expect(preview).not.toContain('data-testid="install-apply-reason"');
    expect(preview).toContain("onClick={() => void props.attempt.submitInstall(undefined, customerApproval()?.consent)");
    expect(controller).toContain("!displayedCustomerConsent || JSON.stringify(approved) !== JSON.stringify(displayedCustomerConsent)");
    expect(preview).not.toContain(".confirm(");
  });

  test("inputs and secrets never reach the URL or browser storage", () => {
    for (const source of pageSources) {
      expect(source).not.toContain("localStorage");
      expect(source).not.toContain("sessionStorage");
      expect(source).not.toContain("indexedDB");
    }
    // The URL changes only by adding or removing the attempt id.
    expect(view.match(/navigate\(/gu)?.length).toBeGreaterThan(0);
    for (const call of view.match(/navigate\([^;]*/gu) ?? []) {
      expect(call).not.toMatch(/drafts|variables|value/u);
    }
    expect(between(urlState, "export function withInstallAttempt(", "export function hasGitInstallEntry(")).toContain("params.set(ATTEMPT_PARAM, attemptId)");
  });

  test("Store route matching imports URL helpers without loading attempt state", () => {
    expect(storeView).toContain('from "./install-attempt-url.ts"');
    expect(storeView).not.toContain('from "./install-attempt.ts"');
    expect(route).toContain('from "./install-attempt-url.ts"');
    expect(route).not.toContain('from "./install-attempt.ts"');
    expect(state).toContain('from "./install-attempt-url.ts"');
  });

  test("setting values leave memory only inside the confirming answer", () => {
    // `variables` is sent by exactly one request: the continue answer.
    const confirm = between(controller, "const confirm = async", "/** 「やめる」");
    expect(confirm).toContain("continue: true,");
    expect(confirm).toContain("variables: values.variables");
    const outsideConfirm = controller.replace(confirm, "");
    expect(outsideConfirm).not.toMatch(/variables:/u);
    // Secret fields are write-only and start empty.
    expect(sheet).toContain('type={variable().sensitive ? "password"');
    expect(sheet).toContain('autocomplete={variable().sensitive ? "new-password" : "off"}');
    // A secret JSON value is a standard password field too, never a textarea
    // masked by a non-standard style that some engines ignore.
    expect(sheet).toContain('<Match when={variable().type === "json" && !variable().sensitive}>');
    expect(pageSources.join("\n")).not.toContain("text-security");
    expect(read("dashboard/src/views/new/install-view.css")).not.toContain("text-security");
    expect(read("dashboard/src/views/new/install-sheet.css")).not.toContain("text-security");
  });

  test("a reopened review prefers current Interface display names and retains an id fallback", () => {
    expect(sheet).toContain('link.displayName || link.choice.interfaceId');
  });

  test("a reopened review asks the app where it stands before offering the apply, while fresh sessions skip the redundant flash", () => {
    const review = between(sheet, "function PlanReview(", "export function InstallScreen(");
    expect(review).toContain("const fresh = () => props.attempt.isFreshSession();");
    expect(review).toContain("getCapsuleApp(capsuleId, { isCurrent: current })");
    expect(review).toContain("getRun(candidateId, { isCurrent: current })");
    expect(review).toContain("fresh() ? false as const");
    expect(review).toContain("when={!entry.loading || (resolved() !== undefined && !resolved()?.verified && !resolved()?.existing)}");
    expect(review).toContain("when={resolved()?.verified}");
    expect(review).toContain("const value = settledOrUndefined(entry);");
    expect(review).toContain("value?.owner === binding() ? value : undefined");
    expect(review).not.toContain("entry.latest");
    expect(review).toContain('app.applied && app.state === "installed" ? "complete" : "manage"');
    const complete = between(review, 'if (value.existing === "complete") {', 'const block =');
    expect(complete).toContain('app.primaryAction === "view_resources" && app.screens.length === 0');
    expect(complete).toContain('!app.incomplete?.includes("screens")');
    expect(complete).toContain("props.onDone(props.action.capsuleId, managementOnly, completedRunId);");
    expect(review).toContain("app.progress.run ?? app.latestRun");
    expect(review).toContain("showPolicyReasons");
    expect(review).not.toContain("getCapsuleApp(capsuleId).catch");
    expect(review).toContain('data-testid="install-review-read-error"');
    const readSucceeded = between(review, '<Show when={!entry.error}>', '</section>');
    expect(readSucceeded).toContain("executionElement(resolved()?.initialRunId)");
    expect(review).toContain("onClick={() => void refetch()}");
  });

  test("installed apps are linked at /apps/:id", () => {
    for (const source of pageSources) expect(source).not.toContain("/workloads/");
    expect(view).toContain("href={appPageHref(done().capsuleId)}");
  });

  test("only an intentional Install can request server continuation, never a settled edit or resume", () => {
    // No separate review or module confirmation button remains.
    expect(sheet).not.toContain("installStore.reviewChanges");
    expect(sheet).not.toContain("installStore.moduleConfirm");
    expect(sheet).not.toContain("installStore.moduleUse");
    const module = between(sheet, "function ModuleChoice(", "function PlanPreview(");
    expect(module).toContain("if (busy() || draft() === path) return;");
    expect(module).toContain('<button type="button" class="iv-module-option"');
    expect(module).toContain("onClick={() => void choose(module.path)}");
    expect(module).not.toContain('type="radio"');
    expect(module.match(/props.attempt.chooseModule\(/gu)).toHaveLength(1);
    // Resume and the legacy preview send an answer without permission to install.
    expect(controller.match(/void confirm\(\)/gu)).toHaveLength(2);
    expect(controller.match(/await confirm\(true\)/gu)).toHaveLength(1);
    expect(controller).toContain("const handoff = explicitInstall && (canHandOffInstall(current, drafts()) || preparedHandoff);");
    expect(controller).toContain("preparedCreateReview(current, drafts()) === preparedCreateReviewId");
    expect(controller).toContain("...(preparedHandoff ? { preparedCreateReviewId } : {}),");
    expect(sheet).toContain("aria-describedby={installDescription()}");
    expect(sheet).toContain("iv-background-note");
    const eligibility = read("dashboard/src/views/new/install-attempt.ts");
    expect(eligibility).toContain("!response?.canInstallInBackground || response.invalidated");
    expect(eligibility).toContain("response.canCreateInBackground !== true || !planIncludedInInstall(response)");
    expect(eligibility).toContain("payload.ok && Object.keys(payload.variables).length === 0");
    const auto = between(controller, "// A complete sheet is confirmed", "// Read once per exact live selection");
    expect(auto).toContain("if (!armed() ||");
    expect(auto).toContain("if (autoSentFor === key) return;");
    expect(auto).toContain("const direct = autoApplyArmed() && !hasManualEdit;");
    expect(auto).toContain("if (current.canInstallInBackground && !direct) return;");
    expect(auto).toContain("const delay = direct ? 0 : settleMs;");
    expect(auto).toContain("void confirm(direct);");
    expect(between(controller, "const resume = () =>", "/** One PATCH")).toContain("void confirm()");
    const submit = between(controller, "const submitInstall = async (", "const disarmAutoApply = () =>");
    expect(submit).toContain("await confirm(true)");
    expect(submit).toContain("fresh.canCreateInBackground !== current.canCreateInBackground");
    expect(submit).toContain("response() === fromStoreClick && !hasManualEdit");
    expect(controller).toContain("!previousKey && !reviewOnly && request.executionReview?.completeInBackground !== true &&");
    expect(controller).toContain("request.executionReview?.createWhenReady === true");
    expect(controller).toContain("request.executionReview?.completeInBackground !== true");
    expect(controller).toContain("if (!adoptOptions.backgroundRequested) drive();");
    expect(eligibility).toContain('response.backgroundPreparation === "active"');
    expect(controller).toContain('current.backgroundPreparation !== "paused"');
    expect(runnerView).toContain("background-preparation-paused");
    expect(sheet.match(/\.confirm\(/gu)).toBeNull();
  });

  test("required configuration is inline and an operation message is rendered only once", () => {
    expect(sheet).not.toContain("<dialog");
    expect(sheet).not.toContain("showModal()");
    expect(sheet.match(/<ScreenError attempt=/gu)).toHaveLength(1);
    const screen = between(sheet, "export function InstallScreen(", 'data-testid="install-details"');
    expect(screen).toContain('data-testid="install-settings"');
    expect(screen).toContain('data-testid="install-connections"');
    expect(sheet).toContain("blockedReason={block() ? t(APPLY_WAIT_TEXT[block()!]) : undefined}");
    expect(sheet).toContain("blockedReasonId={props.attempt.view().progress ? APPLY_REASON_ID : undefined}");
  });

  test("discarding never runs alongside another request", () => {
    const discard = between(controller, "const discard = async", "const restart = async");
    expect(discard).toContain("if (!current || mutating() || reviewHeld()) return false;");
    expect(discard.indexOf("await stopDriving()")).toBeLessThan(discard.indexOf("discardInstallAttempt("));
    // Stopping aborts the reconcile in flight instead of waiting it out.
    expect(between(controller, "const halt = () =>", "onCleanup(")).toContain("driveAbort?.abort();");
    expect(controller).toContain("reconcileGitInstallPlan(before.installPlan.id, { ...scope, boundResponse: true })");
  });

  test("the legacy client orchestration is gone", () => {
    for (const path of [
      "dashboard/src/views/new/InstallLifecycle.tsx",
      "dashboard/src/views/new/install-lifecycle.ts",
      "dashboard/src/views/new/install-helpers.ts",
      "dashboard/src/views/new/install-simplification.css",
      "dashboard/src/lib/install-plan-attempt.ts",
      "dashboard/src/lib/install-recovery.ts",
      "dashboard/src/lib/accepted-initial-install-plan.ts",
      "dashboard/src/lib/auto-apply-consent.ts",
    ]) {
      expect(existsSync(resolve(root, path)), path).toBe(false);
    }
    const api = read("dashboard/src/lib/control-api.ts");
    for (const removed of [
      "createReviewableGitInstallPlan",
      "checkCapsuleCompatibility",
      "prepareCapsuleSourceSnapshot",
      "listSourceSnapshotInstallModules",
      "export async function createSource(",
      "export async function deleteSource(",
    ]) {
      expect(api).not.toContain(removed);
    }
    for (const source of pageSources) {
      expect(source).not.toContain("patchSource");
      expect(source).not.toContain("abandonUnappliedCapsule");
      expect(source).not.toContain("autoSync");
    }
  });

  test("the Store keeps search and links to the Git install page", () => {
    expect(view).toContain('class="iv-hero iv-page-heading"');
    expect(view).toContain('class="iv-catalogue iv-catalogue-browse"');
    expect(view).toContain('href={GIT_INSTALL_ENTRY}');
    expect(view).toContain('label={t("installStore.sourceUrl")}');
    expect(view).toContain('name="gitUrl"');
    expect(view).toContain("setDocumentTitle(t(\"installStore.fromGit\"))");
    expect(view).toContain("setDocumentTitle(title() || t(\"installStore.title\"))");
    const gitEntry = gitView.slice(gitView.indexOf("export default function GitInstallPage("));
    expect(gitEntry).toContain('<a class="iv-back-link" href="/new" onClick={props.backToStore}>');
    // Selecting a listing reflects it into the URL so back and share work.
    expect(view).toContain("const target = `/new?${buildNewQuery(listing)}`;");
    expect(view).toContain("navigate(target);");
  });

  test("the candidate offers one clear Install CTA and one collapsed Install settings disclosure", () => {
    const candidate = between(view, '<Match when={stage() === "candidate"}>', "</Match>");
    expect(candidate).toContain('t("installStore.prepare")');
    expect(candidate).not.toContain('t("installStore.reviewCandidateSettings")');
    expect(candidate).toContain('t("installStore.prepareAnother")');
    expect(candidate).not.toContain("resumableAttempts");
    expect(candidate).not.toContain('t("installStore.resumeAttempt")');
    expect(candidate).not.toContain('t("installStore.install")');
    expect(view).toContain('label={t("installStore.sourceRef")}');
    expect(view).toContain('data-testid="install-source-fields"');
    expect(view).toContain('ref={setInstallSettingsMount}');
    expect(view).toContain('data-testid="install-execution-settings"');
    expect(view).toContain('t("installStore.installSettings")');
    expect(view).toContain('data-testid="install-provenance"');
    const readiness = between(view, "const canStartInstall =", "const install =");
    expect(readiness).toContain('installedApps.state === "ready"');
    expect(view).toContain("if (!canStartInstall() || attempt.mutating() || verifyingInstalled()) return;");
    expect(candidate).toContain("disabled={!canStartInstall() || verifyingInstalled()}");
    expect(view).toContain('readyOrUndefined(connections)');
  });

  test("clearLegacyStoreInstallReceipts removes legacy store-install keys while keeping other storage intact", async () => {
    const { clearLegacyStoreInstallReceipts } = await import(
      "../../../../../dashboard/src/views/new/install-start-receipt.ts"
    );
    const map = new Map<string, string>([
      [`takosumi.store-install:${"a".repeat(64)}`, "[]"],
      [`takosumi.store-install-index:${"b".repeat(64)}`, "[]"],
      ["takosumi.currentWorkspaceId", "ws_alpha"],
      ["tcs.stores", "[\"https://store.example.test\"]"],
    ]);
    const storage = {
      get length() { return map.size; },
      key(index: number) { return [...map.keys()][index] ?? null; },
      getItem(k: string) { return map.get(k) ?? null; },
      setItem(k: string, v: string) { map.set(k, v); },
      removeItem(k: string) { map.delete(k); },
      clear() { map.clear(); },
    } as Storage;

    clearLegacyStoreInstallReceipts(storage);
    expect([...map.keys()]).toEqual(["takosumi.currentWorkspaceId", "tcs.stores"]);
  });

  test("modern CSS stratum consolidation removes side-stripes, raw ad-hoc hex, card bounce, and preserves tabular numerals", () => {
    const baseCss = read("dashboard/src/styles/base.css");
    const appPageCss = read("dashboard/src/views/app/app-page.css");
    const storeCss = read("dashboard/src/views/store/StoreBrowser.css");
    const installSheetCss = read("dashboard/src/views/new/install-sheet.css");
    const waveBCss = read("dashboard/src/styles/wave-b.css");
    const shellCss = read("dashboard/src/styles/shell.css");

    expect(baseCss).toContain("overflow-x: clip;");
    expect(baseCss).toContain("font-style: normal;");
    expect(appPageCss).not.toContain("border-left-width: 4px");
    expect(appPageCss).not.toContain("var(--tg-bg-soft)");
    expect(storeCss).not.toContain("#f4c152");
    expect(storeCss).not.toContain("translateY(-2px)");
    expect(waveBCss).not.toContain("radial-gradient(");
    expect(installSheetCss).toContain("font-variant-numeric: tabular-nums");
    expect(appPageCss).toContain("font-variant-numeric: tabular-nums");
    expect(shellCss).toContain("font-variant-numeric: tabular-nums");
  });

  test("loads optional Git source credentials only after opening their disclosure", () => {
    const sourceConnections = between(view, "const connectionOwner =", "const title =");
    expect(sourceConnections).toContain("connectionsDisclosureOpened() && attempt.view().stage === \"candidate\"");
    expect(view).toContain("if (event.currentTarget.open) setConnectionsDisclosureOpened(true);");
    expect(sourceConnections).toContain("void Promise.resolve(refetchConnections()).catch(() => undefined)");
  });

  test("renders calm human handoff copy, existing-app connect shortcut, and completion host URL fallback", () => {
    expect(view).not.toContain("<p>{context().returnUri}</p>");
    expect(view).toContain('t("installStore.handoffReturnHint"');
    expect(view).toContain('data-testid="install-handoff-notice"');
    expect(view).toContain('data-testid="install-existing-connect"');
    expect(view).toContain('t("installStore.connectExistingAndReturn"');
    expect(view).toContain('t("installStore.createNewAnother")');
    expect(view).toContain('data-testid="install-complete-handoff-open"');
    expect(view).toContain('data-testid="install-complete-host-fallback"');
    expect(view).toContain('data-testid="install-copy-host-url"');
  });

  test("preserves Back to Store history state on reinstall, shares versionSummaryLabel, and parses pasted /install URLs", () => {
    // Task 4: onReinstall keeps installHistoryState so Back to Store stays intact.
    const reinstall = between(runnerView, "onReinstall={() => {", "}}");
    expect(reinstall).toContain("state: installHistoryState(location)");

    // Task 5: Store HEAD ("Development preview") and untrimmed whitespace share versionSummaryLabel.
    // A reviewed ready-to-install release displays its exact version.
    // All other selections, including a custom ref, use the shared labels.
    const summary = between(appView, "const versionSummary = () =>", ";");
    expect(summary).toContain("activeExecutionOffer()?.createWhenReady && stableReview()");
    expect(summary).toContain(": versionSummaryLabel(ref(), fromStore(), t)");
    expect(appView).toContain("versionSummaryLabel(row().source.ref, fromStore(), t)");
    expect(appView).toContain('aria-pressed={ref().trim() === "HEAD"}');
    expect(appView).toContain('const trimmed = ref().trim();\n      return versionLabel(trimmed) ?? (trimmed === "HEAD" ? "HEAD" : undefined);');
    expect(sheet).toContain("versionSummaryLabel(versionText(), props.fromStore, t)");
    expect(sheet).not.toContain("if (resolved && resolved.commit === ref) return resolved.tag;");
    expect(sheet).toContain('attempt.mutating() === "replan"');

    // Task 6: GitInstallPage accepts pasted full /install?... URLs before falling back to raw Git URLs.
    const gitEntry = gitView.slice(gitView.indexOf("export default function GitInstallPage("));
    expect(gitEntry).toContain("const parsed = parseInstallPrefillFromInput(gitUrl());");
    expect(gitEntry).toContain("installReturnPathFromPrefill(parsed ?? { git: gitUrl() })");
  });

  test("Wave 12B / Wave 16A slims bare /new by lazy-loading GitInstallPage, PendingStoreApp, prefill parser, and install chrome CSS", () => {
    const browseCss = read("dashboard/src/views/new/install-browse.css");
    const appChromeCss = read("dashboard/src/views/new/install-app-chrome.css");
    const progressCard = read("dashboard/src/views/new/InstallProgressCard.tsx");
    const pendingStoreApp = read("dashboard/src/views/new/PendingStoreApp.tsx");

    // InstallView lazy-loads GitInstallPage, PendingStoreApp, and install-link without static pulls of heavy install/handoff modules.
    expect(storeView).toContain('const GitInstallPage = lazy(routeModule(() => import("./GitInstallPage.tsx")));');
    expect(storeView).toContain('const PendingStoreApp = lazy(routeModule(() => import("./PendingStoreApp.tsx")));');
    expect(storeView).toContain('const loadInstallLink = routeModule(() => import("../../lib/install-link.ts"));');
    expect(storeView).toContain('import { appPageHref, GIT_INSTALL_ENTRY } from "../../lib/app-url.ts";');
    for (const forbidden of [
      'from "../../lib/install-return-context.ts"',
      'from "../../lib/install-link.ts"',
      'from "../../lib/app-handoff.ts"',
      'from "../../lib/app-links.ts"',
      'from "./InstallProgressCard.tsx"',
      'from "./install-runner.ts"',
      'from "./install-screen.ts"',
      'import "./install-app-chrome.css"',
    ]) {
      expect(storeView, `InstallView must not statically import ${forbidden}`).not.toContain(forbidden);
    }

    // Prefill validation suspends inside AppShell's existing <Suspense> via direct prefillValidation() read
    // rather than committing an empty <Match when={checkingPrefill()}>{null}</Match>.
    expect(storeView).toContain("const resolved = prefillValidation();");
    expect(storeView).toContain('<Show when={prefillStatus() !== "pending"}>');
    expect(storeView).not.toContain("checkingPrefill");
    expect(storeView).not.toContain("prefillValidationError");

    // Bare /new stylesheet stays non-empty with only Store browse rules, while
    // configure-page framing, progress cards (with :where() guards so install-view.css
    // short-landscape rules always win regardless of chunk order), and Git entry rules
    // live in install-app-chrome.css.
    expect(storePage).toContain('import "./install-browse.css";');
    expect(storeView).not.toContain('import "./install-browse.css";');
    expect(browseCss).toContain(".iv-page {");
    expect(browseCss).toContain(".iv-git-link {");
    expect(browseCss).not.toContain(".iv-page.iv-git-entry");
    expect(browseCss).not.toContain(".iv-form {");
    expect(browseCss).not.toContain(".iv-git-example");
    expect(browseCss).not.toContain(".iv-progress-card {");
    expect(browseCss).not.toContain(".iv-progress-check {");
    expect(browseCss).not.toContain(".iv-progress-hint {");
    expect(browseCss).not.toContain(".iv-configure-page {");
    expect(browseCss).not.toContain(".iv-app-icon");
    expect(appChromeCss).toContain(".iv-page.iv-git-entry {");
    expect(appChromeCss).toContain(".iv-form {");
    expect(appChromeCss).toContain(".iv-form > .tg-btn {");
    expect(appChromeCss).toContain(".iv-git-example {");
    expect(appChromeCss).toContain(".iv-progress-card {");
    expect(appChromeCss).toContain(".iv-progress-body {");
    expect(appChromeCss).toContain(".iv-progress-ring {");
    expect(appChromeCss).toContain(".iv-progress-headline {");
    expect(appChromeCss).toContain(".iv-progress-check {");
    expect(appChromeCss).toContain(".iv-progress-hint {");
    expect(appChromeCss).toContain(".iv-progress-actions .iv-action-row {");
    expect(appChromeCss).toContain(".iv-configure-page {");
    expect(appChromeCss).toContain(".iv-back-link {");
    expect(appChromeCss).toContain(":where(.iv-app-surface) {");
    expect(appChromeCss).toContain(":where(.iv-app-head) {");
    expect(appChromeCss).toContain(":where(.iv-app-icon) {");
    expect(appChromeCss).toContain(":where(.iv-app-intro h1) {");
    expect(appChromeCss).not.toContain("white-space: nowrap;");
    for (const [name, src] of [
      ["AppInstallPage.tsx", appView],
      ["InstallAttemptRunner.tsx", runnerView],
      ["InstallProgressCard.tsx", progressCard],
      ["GitInstallPage.tsx", gitView],
      ["PendingStoreApp.tsx", pendingStoreApp],
    ] as const) {
      expect(src, `${name} must import install-app-chrome.css`).toContain('import "./install-app-chrome.css";');
    }
    expect(appView).toContain('<HomeLinkInInstallHeader.Provider value={() => activityReturn(location) === "/"}>');
  });
});
