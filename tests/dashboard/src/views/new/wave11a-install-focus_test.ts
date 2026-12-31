import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const newViewsRoot = resolve(import.meta.dir, "../../../../../dashboard/src/views/new");
const readNewView = (file: string) => readFileSync(resolve(newViewsRoot, file), "utf8");

describe("Wave 11A install flow focus, busy feedback, announcements, and error reporting", () => {
  test("InstallAttemptRunner isolates Edit vs Cancel discard busy state, keeps a persistent stage announcer, preserves Spinner accessible name, and reports clipboard copy status", () => {
    const runner = readNewView("InstallAttemptRunner.tsx");

    // Persistent single polite live region announces install stage transitions.
    expect(runner).toContain('data-testid="install-stage-status"');
    expect(runner).toContain('<span class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="install-stage-status">');
    expect(runner).toContain("{stageAnnouncement()}");

    // Both completion paths announce the visible finalizing text once.
    const completeSlice = runner.slice(
      runner.indexOf('data-testid="install-complete"'),
      runner.indexOf("function AttemptProblem("),
    );
    expect(completeSlice.match(/<span class="iv-complete-reading" role="status">/gu)).toHaveLength(2);
    expect(completeSlice.match(/<span class="iv-complete-reading" role="status">\s*<Spinner size=\{18\} decorative \/>/gu)).toHaveLength(2);
    expect(completeSlice).not.toContain('class="iv-complete-reading-text" aria-hidden="true"');

    // copyHostUrl reports copied or failed feedback instead of swallowing errors silently.
    expect(runner).toContain('const [copyHostUrlState, setCopyHostUrlState] = createSignal<"idle" | "copied" | "failed">("idle");');
    expect(runner).toContain('setCopyHostUrlState("failed");');
    expect(runner).toContain('data-testid="install-copy-host-url-status"');
    expect(runner).toContain('t("app.phone.copied")');
    expect(runner).toContain('t("app.phone.copyFailed")');

    // AttemptProblem keeps Edit and Cancel buttons mounted while discarding and spins only the clicked one.
    const problemSlice = runner.slice(runner.indexOf("function AttemptProblem("));
    expect(problemSlice).toContain('const [discardSource, setDiscardSource] = createSignal<"edit" | "discard">();');
    expect(problemSlice).toContain("const canShowDiscard = () => view().canDiscard || discarding();");
    expect(problemSlice).toContain('disabled={view().primaryBlocked && props.attempt.mutating() !== "restart"}');
    expect(problemSlice).toContain('busy={discarding() && discardSource() === "edit"}');
    expect(problemSlice).toContain('disabled={props.attempt.mutating() !== undefined && !(discarding() && discardSource() === "edit")}');
    expect(problemSlice).toContain('busy={discarding() && discardSource() !== "edit"}');
    expect(problemSlice).toContain('disabled={props.attempt.mutating() !== undefined && !(discarding() && discardSource() !== "edit")}');
  });

  test("InstallSheet preserves StopButton/ModuleChoice focus, shows PlanReview Retry busy state, manages inline ConnectionCreateForm focus/Escape without duplicate Close buttons, and surfaces unavailable adoption errors", () => {
    const sheet = readNewView("InstallSheet.tsx");
    const installSheetCss = readNewView("install-sheet.css");

    // StopButton stays focusable while its own discard is in flight.
    const stopBlock = sheet.slice(
      sheet.indexOf("function StopButton("),
      sheet.indexOf("function isActivelyWorking("),
    );
    expect(stopBlock.length).toBeGreaterThan(0);
    expect(stopBlock).toContain('busy={props.attempt.mutating() === "discard"}');
    expect(stopBlock).toContain('disabled={!props.attempt.view().canDiscard && props.attempt.mutating() !== "discard"}');

    // ModuleChoice uses aria-busy + aria-disabled instead of native disabled so focus is retained,
    // and install-sheet.css styles the aria-busy/aria-disabled states visually.
    const moduleBlock = sheet.slice(
      sheet.indexOf("function ModuleChoice("),
      sheet.indexOf("function PlanPreview("),
    );
    expect(moduleBlock.length).toBeGreaterThan(0);
    expect(moduleBlock).toContain('aria-busy={busy() ? "true" : undefined}');
    expect(moduleBlock).toContain('aria-busy={busy() && draft() === module.path ? "true" : undefined}');
    expect(moduleBlock).toContain('aria-disabled={busy() ? "true" : undefined}');
    expect(moduleBlock).not.toContain("disabled={busy()}");
    expect(installSheetCss).toContain('.iv-module-options:disabled .iv-module-option, .iv-module-options[aria-busy="true"] .iv-module-option, .iv-module-option[aria-disabled="true"] { cursor: wait; opacity: 0.65; }');

    // PlanReview unverified Retry button carries busy={entry.loading}.
    const unverifiedIdx = sheet.indexOf('data-testid="install-review-unverified"');
    expect(unverifiedIdx).toBeGreaterThan(0);
    const unverifiedSlice = sheet.slice(unverifiedIdx, unverifiedIdx + 400);
    expect(unverifiedSlice).toContain("busy={entry.loading}");

    // Inline ConnectionCreateForm keeps strictly one Close button per row (no onCancel/focusOnMount props),
    // closes on Escape from .iv-inline-connect restoring toggle focus, focuses first interactive control on open
    // only while focus is on toggle/body, styles row errors as .iv-error, and handles "unavailable" in both paths.
    const inlineConnectSlice = sheet.slice(
      sheet.indexOf('class="iv-inline-connect"'),
      sheet.indexOf("</DeferredSettings>"),
    );
    expect(inlineConnectSlice).not.toContain("onCancel=");
    expect(inlineConnectSlice).not.toContain("focusOnMount");
    expect(inlineConnectSlice).toContain('event.key === "Escape" && !event.defaultPrevented && !isImeComposing(event)');
    expect(inlineConnectSlice).toContain("setConnecting(undefined);");
    expect(inlineConnectSlice).toContain("focusToggleIfLost(requirement());");
    expect(sheet).toContain("createEffect(on(connecting, (key) => {");
    expect(sheet).toContain('active !== toggle');
    expect(sheet).toContain("input:not([disabled]):not([type='hidden']), select:not([disabled]), textarea:not([disabled]), button:not([disabled])");
    expect(sheet).toContain('<p class="iv-error" role="alert">{message()}</p>');
    expect(sheet).not.toContain('<p class="iv-muted" role="alert">{message()}</p>');
    const adoption = sheet.slice(sheet.indexOf("const connectionOwner ="), sheet.indexOf("const sameKeys ="));
    expect(adoption).toContain("sessionIsCurrent() && !locked()");
    expect(adoption).toContain("attempt() === currentAttempt && plan()?.id === attemptId");
    expect(adoption).toContain("rows().some((row) => connectionKey(row) === key)");
    expect(adoption).toMatch(/if \(!isCurrent\(\)\) return;\s*const adopted = await attempt\(\)\.adoptConnection\(requirement, connectionId, isCurrent\);\s*if \(!isCurrent\(\)\) return;/u);
    expect(adoption).toContain('else if (adopted === "unavailable")');
    expect(adoption).toContain('attempt().error() ?? t("common.fetchFailedGeneric")');
    expect(adoption).toContain("await adopt(requirement, connectionId, isCurrent);");
    const form = sheet.slice(sheet.indexOf("const InlineConnectionForm ="), sheet.indexOf("const choosable ="));
    expect(form).toContain("const isCurrent = connectionOwner(req);");
    expect(form).toContain('connection.status === "verified") await adopt(req, connection.id, isCurrent, connection.displayName)');
    expect(adoption).toMatch(/if \(!isCurrent\(\)\) return;\s*rememberAdoptedCandidate\(requirement, connectionId, displayName\);/u);
    expect(adoption.match(/forgetAdoptedCandidate\(requirement, connectionId\);/gu)).toHaveLength(2);
    expect(form).toContain("verify(req, connectionId, isCurrent)");
    expect(inlineConnectSlice).toContain("<InlineConnectionForm />");
    expect(form).not.toContain("onCancel=");
    expect(form).not.toContain("focusOnMount");
  });

  test("InstallProgressCard marks active stages aria-busy and leaves complete non-busy", () => {
    const progressCard = readNewView("InstallProgressCard.tsx");
    expect(progressCard).toContain('const active = () => props.stage !== "complete";');
    expect(progressCard).toContain('aria-busy={active() ? "true" : undefined}');
  });

  test("InstallExecution renders #iv-review-title unconditionally with focus transitions, removes redundant busy+disabled, and stabilizes Reload costs", () => {
    const exec = readNewView("InstallExecution.tsx");

    // #iv-review-title stays mounted in the DOM (visually hidden when inactive) so aria-labelledby never dangles.
    expect(exec).toContain('<h2 ref={reviewTitleRef} id="iv-review-title" tabindex="-1">');
    expect(exec).toContain("const reviewFocusState = createMemo(() => {");
    expect(exec).toContain("reviewTitleRef.focus({ preventScroll: true });");

    // No redundant native disabled paired with busy on discard, failed-review retries, or recheckApply.
    expect(exec).not.toContain("disabled={applying() || discarding()}");
    expect(exec).not.toContain("disabled={restarting()}");
    expect(exec).not.toContain("disabled={applying() || checkingApply()}");
    expect(exec).toContain("if (discarding() || applying() || restarting() || approving()) return;");

    // The destination retry keeps focus during retry and restores cleanly if the button unmounts on recovery.
    expect(exec).toContain("const [retryingPlanCostFor, setRetryingPlanCostFor] = createSignal<string>();");
    expect(exec).toContain("const reloadPlanCost = async (button?: HTMLButtonElement) => {");
    expect(exec).toContain("busy={planCost.loading || retryingPlanCostFor() === reviewedPlanRunId()}");
    expect(exec).toContain("onClick={(event) => void reloadPlanCost(event.currentTarget)}");
  });

  test("AppInstallPage preserves duplicate-install safety guard on form submit, surfaces installedApps.loading busy feedback, and adds Retry busy guards", () => {
    const page = readNewView("AppInstallPage.tsx");

    // An ordinary submit cannot opt into a separate install or bypass the priced action.
    const formIdx = page.indexOf('id="install-start-form"');
    expect(formIdx).toBeGreaterThan(0);
    const formEnd = page.indexOf("<Show", formIdx);
    expect(formEnd).toBeGreaterThan(formIdx);
    const formHeader = page.slice(formIdx, formEnd);
    expect(formHeader).toContain("event.preventDefault();");
    expect(formHeader).toContain("if (!activeExecutionOffer()) install();");
    expect(formHeader).not.toContain("relatedIds()");
    expect(page).toContain("if (separateFrom !== relatedIds()) return;");
    expect(page).toContain("consent.separateFrom !== separateFrom");

    // Install start buttons surface installedApps.loading in busy.
    expect(page).toContain('busy={attempt.mutating() === "start" || listing.loading || installedApps.loading}');
    expect(page).toContain('busy={attempt.mutating() === "start" || installedApps.loading}');

    // RetryInstalledRead and retryConnections have busy + re-entry guards and stay mounted during retry.
    expect(page).toContain("const [retryingInstalledApps, setRetryingInstalledApps] = createSignal(false);");
    expect(page).toContain("busy={retryingInstalledApps() || installedApps.loading}");
    expect(page).toContain("<Show when={installedApps.error || partialInventory() || retryingInstalledApps()}>");
    expect(page).toContain("const [retryingConnections, setRetryingConnections] = createSignal(false);");
    expect(page).toContain("void Promise.resolve(refetchConnections()).catch(() => undefined)");
  });
});
