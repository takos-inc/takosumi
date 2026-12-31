/**
 * Wave 12A regressions for App Management panes state-machine, focus, and
 * polling hardening:
 * 1. AppManagePage + AppDangerSection: per-action danger busy avoids native
 *    `disabled` on the clicked trigger during chunk load so ConfirmDialog
 *    captures and restores focus cleanly.
 * 2. AppManagePage: scope-guarded `dismissPlan` (with focus restore),
 *    `reviewDrift` `isCurrent` + `review_drift` busy wiring, and `#app-review`
 *    `tabindex="-1"` open/close/finish focus management without stealing focus.
 * 3. AppUninstallFlow: 401/403/404 and `document.hidden` polling guards,
 *    `visibilitychange` recheck, `manualRetrying` busy feedback, and explicit
 *    user Retry on definite non-indeterminate `approveRun`/`createApplyRun`
 *    failures (never automatic, never when `applyUnconfirmed()`).
 * 4. AppLinkedSection: `confirm()` before `busy`, `cancelChoosing()` only on
 *    submit success, per-row/action `busyActionKey`, focus into `<Select>` /
 *    fallback on choose, and focus restore on Cancel / non-IME Escape.
 * 5. AppAttentionSection: excludes each button's own active busy state from
 *    native `disabled` and wires `busy` for `reviewDrift`.
 * 6. AppVersionSection & AppReAdoptionInputs: focusable saving auto-update
 *    toggle with status text, busy on `autoCheckSaved`/Rollback/Pin, persistent
 *    previous-versions Retry button; per-field re-adoption validation, first
 *    invalid focus, clearing errors on `edit()`, and Read/Submit busy guards.
 * 7. AppPhoneSection, AppUninstallConnectionRecovery, AppCreatedSection:
 *    confirm Cancel/Escape focus, Forget checkbox focus + polite status,
 *    Share/Copy busy; recovery Cancel + focus + persistent Retry/Refresh;
 *    Created Inventory/Cost persistent Retry with busy + recovery focus.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CapsuleAppLink } from "takosumi-contract";
import { ControlApiError } from "../../../../../dashboard/src/lib/control-api-error.ts";
import {
  buildReAdoptionInputs,
  buildReAdoptionModuleSecrets,
  prepareSecretRevisionInputs,
  initialReAdoptionDrafts,
  reAdoptionRevisionFromError,
} from "../../../../../dashboard/src/lib/re-adoption-inputs.ts";
import { createReAdoptionPlanSubmission } from "../../../../../dashboard/src/lib/re-adoption-plan.ts";
import { reAdoptionContext } from "../../../fixtures/re-adoption-context.ts";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

type SolidModule = typeof import("solid-js");

async function loadSolid(): Promise<SolidModule> {
  return (await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  )) as unknown as SolidModule;
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`boundary not found: ${start} -> ${end}`);
  return source.slice(from, to);
}

const transpile = (source: string) =>
  new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source);

describe("Wave 12A.1: AppManagePage + AppManageWorkspace + AppDangerSection ConfirmDialog focus preservation", () => {
  const page = read("views/app/AppManagePage.tsx");
  const workspace = read("views/app/AppManageWorkspace.tsx");
  const danger = read("views/app/AppDangerSection.tsx");

  test("withDangerBundle tracks AppDangerActionKind, preserves trigger focus, and wires busyDangerAction", () => {
    expect(workspace).toContain("const [dangerActionPending, setDangerActionPending] = createSignal<AppDangerActionKind>();");
    expect(workspace).toContain("const [activeDangerAction, setActiveDangerAction] = createSignal<AppDangerActionKind>();");
    expect(workspace).toContain("const busyDangerAction = (): AppDangerActionKind | undefined =>");
    const bundleSlice = between(workspace, "  const withDangerBundle = async (", "\n  const retryUninstallRead =");
    expect(bundleSlice).toContain("const runToken = ++dangerBundleRunToken;");
    expect(bundleSlice).toContain("const isSameScope = () => ownsPage() && uninstallScope() === scope;");
    expect(bundleSlice).toContain("const isCurrentRun = () => isSameScope() && dangerBundleRunToken === runToken;");
    expect(bundleSlice).toContain("document.activeElement instanceof HTMLElement");
    expect(bundleSlice).toContain("setDangerActionPending(kind)");
    expect(bundleSlice).toContain("triggerEl.focus({ preventScroll: true })");
    const runTrySlice = bundleSlice.slice(bundleSlice.indexOf("await run(mod);"));
    expect(runTrySlice).toContain("if (isCurrentRun())");
    expect(runTrySlice).toContain("if (isCurrentRun() && activeDangerAction() === kind) setActiveDangerAction(undefined);");
    expect(runTrySlice).not.toContain("isStillCurrent()");
    expect(workspace).toContain('withDangerBundle("confirm_uninstall"');
    expect(workspace).toContain('withDangerBundle("schedule_uninstall"');
    expect(workspace).toContain('withDangerBundle("cancel_uninstall"');
    expect(workspace).toContain('withDangerBundle("retry_read"');
    expect(workspace).toContain("busyDangerAction,");

    // Overview Uninstall button keeps focus via aria-disabled/aria-busy instead of native disabled on self-action.
    const overviewBtn = between(page, 'data-testid="app-overview-uninstall"', "</button>");
    expect(overviewBtn).toContain("disabled={overviewUninstallBlocked(view())}");
    expect(overviewBtn).toContain('aria-disabled={overviewUninstallBusy() || overviewUninstallBlocked(view()) ? "true" : undefined}');
    expect(overviewBtn).toContain('aria-busy={overviewUninstallBusy() ? "true" : undefined}');
    expect(overviewBtn).toContain("if (overviewUninstallBusy()) return;");
  });

  test("AppDangerSection excludes each button's own active busy action from native disabled", () => {
    expect(danger).toContain("export type AppDangerActionKind =");
    expect(danger).toContain("readonly busyDangerAction?: () => AppDangerActionKind | undefined;");
    expect(danger).toContain('ctrl.busyDangerAction?.() === "confirm_uninstall"');
    expect(danger).toContain('ctrl.busyDangerAction?.() === "schedule_uninstall"');
    expect(danger).toContain("const otherDangerBusy = (selfBusy: boolean) => ctrl.uninstallBusy() && !selfBusy;");
    expect(danger).toContain("busy={confirmBusy()}");
    expect(danger).toContain("otherDangerBusy(confirmBusy())");
    expect(danger).toContain("busy={scheduleBusy()}");
    expect(danger).toContain("otherDangerBusy(scheduleBusy())");
    expect(danger).toContain("busy={forceRemoveBusy()}");
    expect(danger).toContain("otherDangerBusy(forceRemoveBusy())");
    expect(danger).not.toContain("disabled={ctrl.uninstallBusy() ||");
  });

  test("cloud-detached management removal stays available at the danger entry and remains guarded", () => {
    const actions = read("views/app/app-uninstall-actions.ts");
    const flow = read("views/app/AppUninstallFlow.tsx");
    expect(danger).toContain('when={view().applied && ctrl.onForceRemove}');
    expect(danger).toContain('data-testid="app-detach-from-takosumi"');
    expect(danger).toContain("disabled={detachBlocked()}");
    expect(danger).toContain("ctrl.hasActiveReview()");
    expect(danger).toContain("ctrl.hasUninstallRecovery()");
    expect(danger).not.toContain('data-testid="app-force-remove-options"');
    expect(flow).not.toContain('t("app.uninstall.forceRemoveCta")');
    const detach = actions.slice(
      actions.indexOf("export async function executeForceRemoveCapsule("),
      actions.indexOf("export async function executeConfirmAndUninstall("),
    );
    expect(detach).toContain("!ctx.isOwner()");
    expect(detach).toContain("appRemovalStateIssue(shown)");
    expect(detach).toContain("ctx.uninstallRecovery()");
    expect(detach).toContain("ctx.confirm({");
    expect(detach).toContain("await forceRemoveCapsule(inst.id");
    expect(detach).toContain("ctx.leaveDetachedApp()");
    expect(detach).not.toContain("ctx.leaveRemovedApp()");
    expect(detach).not.toContain("readRemovalOffer(");
  });
});

describe("Wave 12A.2: AppManageWorkspace dismissPlan guards, reviewDrift isCurrent, and #app-review focus", () => {
  const workspace = read("views/app/AppManageWorkspace.tsx");

  test("dismissPlan is scope-guarded like retryScreen, resets on app switch, and restores focus if lost", () => {
    const dismissSlice = between(workspace, "  const dismissPlan = async (", "\n  const reviewDrift =");
    expect(dismissSlice).toContain("if (!forApp || !isOwner() || dismissBusy()) return;");
    expect(dismissSlice).toContain("if (!ownsPage()) return;");
    expect(dismissSlice).toContain("const { ownsScreen, read } = screenRecoveryScope();");
    expect(dismissSlice).toContain("const isCurrent = () => read.isCurrent() && isOwner();");
    expect(dismissSlice).toContain('await Promise.resolve(refetchApp({ isCurrent, cache: "no-store" })).catch(() => {});');
    expect(dismissSlice).toContain('document.getElementById("attention-title")');
    expect(dismissSlice).toContain('document.getElementById("ap-app-title")');
    expect(dismissSlice).toContain("if (isCurrent()) {");
    expect(dismissSlice).toContain("if (ownsScreen()) setDismissBusy(false);");
    expect(workspace).toContain("setDismissBusy(false);");

    const driftSlice = between(workspace, "  const reviewDrift = () =>", "\n  const fixConnection =");
    expect(driftSlice).toContain('async (isCurrent) => await reviewExecution("plan", capsuleId(), isCurrent');
    expect(driftSlice).toContain("planCapsule(capsuleId(), { isCurrent, approvalHeader })");
    expect(driftSlice).toContain('{ target: "review_drift" }');
  });

  test("#app-review has tabindex=-1, focuses on open, and restores focus on close/finish only when inside or dropped", () => {
    expect(workspace).toContain('id="app-review"\n          tabindex="-1"');
    const scrollSlice = between(workspace, "function scrollToSection(", "\nexport interface AppWorkspacePanes");
    expect(scrollSlice).toContain('if (section === "review") target?.focus({ preventScroll: true });');

    const startSlice = between(workspace, "  const startReview = async (", "\n  // After a review ends");
    expect(startSlice).toContain('document.getElementById("app-review")');
    expect(startSlice).toContain("reviewEl?.focus({ preventScroll: true });");

    const closeSlice = between(workspace, "  const reviewHasOrLostFocus = (): boolean =>", "\n  // A review, its errors");
    expect(closeSlice).toContain("if (focused === null || focused === document.body) return true;");
    expect(closeSlice).toContain("return Boolean(reviewEl?.contains(focused));");
    expect(closeSlice).toContain("activeSection() !== sectionAtClose");
    expect(closeSlice).toContain("if (focused !== null && focused !== document.body && !reviewEl?.contains(focused))");
    expect(closeSlice).toContain('`${APP_PAGE_SECTIONS[section]}-title`');
    expect(closeSlice).toContain('`${APP_PAGE_SECTIONS[sectionAtClose]}-title`');
    expect(closeSlice).toContain('document.getElementById("ap-app-title")');
    expect(closeSlice).toContain("restoreFocusAfterReview(active.section, shouldRestore);");

    const finishSlice = between(workspace, "  const finishReview = (active: ActiveReview) =>", "\n  const resumeConfigurationReview =");
    expect(finishSlice).toContain("const shouldRestore = reviewHasOrLostFocus();");
    expect(finishSlice).toContain("restoreFocusAfterReview(active.section, shouldRestore);");
  });
});

describe("Wave 12A.3: AppUninstallFlow polling guards, manualRetrying, and explicit transition retry", () => {
  const flow = read("views/app/AppUninstallFlow.tsx");

  test("guards 3s fallback polling on 401/403/404, offline, backoff, and document.hidden and adds visibilitychange + online recheck", () => {
    const pollSlice = between(flow, "    const timer = globalThis.setInterval(", "\n  const retryRead =");
    expect(pollSlice).toContain("isRunReadUnavailable(run.error)");
    expect(pollSlice).toContain('(typeof document !== "undefined" && document.hidden)');
    expect(pollSlice).toContain('(typeof navigator !== "undefined" && navigator.onLine === false)');
    expect(pollSlice).toContain("consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES");
    expect(pollSlice).toContain("needsRunStream(latest)");
    expect(pollSlice).toContain('document.addEventListener("visibilitychange", onVisibility)');
    expect(pollSlice).toContain('document.removeEventListener("visibilitychange", onVisibility)');
    expect(pollSlice).toContain('window.addEventListener("online", onOnline)');
    expect(pollSlice).toContain('window.removeEventListener("online", onOnline)');
    expect(pollSlice).toContain("(approvalUnconfirmed() || needsRunStream(runLatest()))");
  });

  test("wires manualRetrying busy state on initial read failure and explicit Retry on definite approve/apply errors only", () => {
    expect(flow).toContain("const [manualRetrying, setManualRetrying] = createSignal(false);");
    expect(flow).toContain("busy={manualRetrying()}");
    expect(flow).toContain("onClick={(event) => void retryRead(event.currentTarget)}");

    // Definite non-indeterminate failures expose an explicit user Retry button; indeterminate/refused never do.
    expect(flow).toContain("const [retryableTransition, setRetryableTransition] = createSignal<");
    expect(flow).toContain("!(cause instanceof ControlApiIndeterminateError)");
    expect(flow).toContain('setRetryableTransition({ kind: "approve", runId: latest.id });');
    expect(flow).toContain('setRetryableTransition({ kind: "apply", runId: latest.id });');
    const indetSlice = between(
      flow,
      'if (cause instanceof ControlApiIndeterminateError && cause.operation === "apply") {',
      "if (!ownsApply(attempt)) return;",
    );
    expect(indetSlice).toContain("setRetryableTransition(undefined);");

    const retryGuardSlice = between(flow, "  const canRetryTransition = () =>", "\n  const isStep2 =");
    expect(retryGuardSlice).toContain("policyBlocked() ||");
    expect(retryGuardSlice).toContain("applyUnconfirmed() ||");
    expect(retryGuardSlice).toContain("Boolean(refusedConnectionPlan()) ||");
    expect(retryGuardSlice).toContain("attemptedApprove.delete(retryable.runId);");
    expect(retryGuardSlice).toContain("attemptedApply.delete(retryable.runId);");
    const policyBlockedMatch = between(flow, "<Match when={policyBlocked()}>", "<Match when={refusedConnectionPlan()}>");
    expect(policyBlockedMatch).not.toContain("canRetryTransition()");
    expect(flow).toContain("<Show when={canRetryTransition()}>");
    expect(flow).toContain("onClick={(event) => retryTransition(event.currentTarget)}");
  });
});

describe("Wave 12A.4: AppLinkedSection confirm-before-busy, save-error retention, and focus flow", () => {
  const linked = read("views/app/AppLinkedSection.tsx");

  test("actual controller awaits confirm before busy, keeps editor open on Save failure, and closes on Save success", async () => {
    const solid = await loadSolid();
    const controllerSource = between(
      linked,
      "  const { confirm } = useConfirmDialog();",
      "\n  const stateText = ",
    );

    let busyDuringConfirm: boolean | undefined;
    let confirmDecision = false;
    let setLinkShouldFail = true;
    let onChangedCalls = 0;
    let editingDuringOnChanged: string | undefined;
    let busyDuringOnChanged: boolean | undefined;

    const harness = solid.createRoot((dispose) => {
      const props = {
        app: { capsuleId: "cap_consumer" },
        active: true,
        isAppCurrent: () => true,
        onChanged: async () => {
          onChangedCalls += 1;
          editingDuringOnChanged = api.editing();
          busyDuringOnChanged = api.busy();
        },
      };
      const api = new Function(
        "props",
        "useConfirmDialog",
        "createEffect",
        "createSignal",
        "on",
        "onCleanup",
        "currentSessionCheck",
        "locale",
        "t",
        "getInterfaceLinkCandidates",
        "friendlyError",
        "setInterfaceLink",
        "revokeInterfaceLink",
        "decideInterfaceLink",
        "interfacePermissionList",
        `${transpile(controllerSource)}; return { editing, choice, busy, busyActionKey, error, startChoosing, cancelChoosing, save, revoke, decide };`,
      )(
        props,
        () => ({
          confirm: async () => {
            busyDuringConfirm = api.busy();
            return confirmDecision;
          },
        }),
        solid.createEffect,
        solid.createSignal,
        solid.on,
        solid.onCleanup,
        () => () => true,
        () => "en",
        (key: string) => key,
        async () => ({
          candidates: [
            {
              interfaceId: "iface_1",
              providerCapsuleId: "cap_p",
              providerCapsuleName: "Provider",
              interfaceName: "API",
            },
          ],
          generation: 2,
        }),
        (cause: unknown) => ({ message: cause instanceof Error ? cause.message : "error" }),
        async (_c: string, _r: string, _i: unknown, scope: { beforeDispatch: () => void }) => {
          scope.beforeDispatch();
          if (setLinkShouldFail) throw new Error("Save rejected");
        },
        async () => {},
        async () => {},
        () => "read",
      );
      return { api, dispose };
    });

    const row = {
      consumerCapsuleId: "cap_consumer",
      requirementKey: "calendar",
      generation: 1,
      permissions: ["read"],
      linkId: "lnk_1",
    } as unknown as CapsuleAppLink;

    try {
      // 1. Cancelling confirm() MUST NOT set busy() while confirm dialog is open.
      confirmDecision = false;
      await harness.api.revoke(row);
      expect(busyDuringConfirm).toBe(false);
      expect(harness.api.busy()).toBe(false);
      expect(harness.api.busyActionKey()).toBeUndefined();

      // 2. Failed Save keeps editing open and preserves the user's selected choice.
      await harness.api.startChoosing(row);
      expect(harness.api.editing()).toBe("cap_consumer:calendar");
      expect(harness.api.choice()).toBe("iface_1");

      setLinkShouldFail = true;
      await harness.api.save(row);
      expect(harness.api.error()).toBe("Save rejected");
      expect(harness.api.editing()).toBe("cap_consumer:calendar");
      expect(harness.api.choice()).toBe("iface_1");
      expect(onChangedCalls).toBe(1);

      // 3. Successful Save keeps editor open while onChanged runs, then clears busy before closing.
      setLinkShouldFail = false;
      await harness.api.save(row);
      expect(editingDuringOnChanged).toBe("cap_consumer:calendar");
      expect(busyDuringOnChanged).toBe(true);
      expect(harness.api.error()).toBeUndefined();
      expect(harness.api.busy()).toBe(false);
      expect(harness.api.editing()).toBeUndefined();
      expect(onChangedCalls).toBe(2);
    } finally {
      harness.dispose();
    }
  });

  test("source tracks per-row busyActionKey, focuses Select/fallback on open, and restores focus on Cancel/Escape", () => {
    const changeFinally = between(linked, "    } finally {", "\n  const save =");
    expect(changeFinally.indexOf("setBusyActionKey(undefined)")).toBeGreaterThan(-1);
    expect(changeFinally.indexOf("setBusyActionKey(undefined)")).toBeLessThan(
      changeFinally.indexOf("if (succeeded && visible.isCurrent()) cancelChoosing();"),
    );
    expect(linked).toContain('busy={busyActionKey() === `approve:${rowKey(row)}`}');
    expect(linked).toContain('disabled={busy() && busyActionKey() !== `approve:${rowKey(row)}`}');
    expect(linked).toContain('busy={busyActionKey() === `decline:${rowKey(row)}`}');
    expect(linked).toContain('busy={busyActionKey() === `revoke:${rowKey(row)}`}');
    expect(linked).toContain('busy={busyActionKey() === `save:${rowKey(row)}`}');
    expect(linked).toContain('choiceContainer.querySelector<HTMLElement>("select:not([disabled])")');
    expect(linked).toContain('choiceContainer.querySelector<HTMLElement>("button:not([disabled])")');
    expect(linked).toContain('if (event.key !== "Escape" || isImeComposing(event) || busy()) return;');
    expect(linked).toContain("cancelChoosing({ restoreFocus: true })");
  });
});

describe("Wave 12A.5: AppAttentionSection excludes own busy state from disabled and wires reviewDrift busy", () => {
  const attention = read("views/app/AppAttentionSection.tsx");

  test("every busy action button excludes its own active busy state from disabled", () => {
    expect(attention).toContain('busy={props.startingAction === "continue_install"}\n            disabled={props.busy && props.startingAction !== "continue_install"}');
    expect(attention).toContain("busy={props.screenRetryBusy}\n            onClick={() => props.actions.retryScreen(problem)}");
    expect(attention).toContain('const busy = () => props.startingAction === "retry";');
    expect(attention).toContain("const disabled = () => props.busy && !busy();");
    // Both the plain and quoted actions retain focus while starting their own retry.
    for (const call of ["retry(problem)", "retry(problem, offer())"]) {
      expect(attention.replace(/\s+/gu, " ")).toContain(
        `busy={busy()} disabled={disabled()} onClick={() => props.actions.${call}}`,
      );
    }
    expect(attention).toContain('busy={props.startingAction === "review_drift"}\n            disabled={props.busy && props.startingAction !== "review_drift"}');
    expect(attention).toContain("busy={props.dismissBusy}\n            disabled={props.busy && !props.dismissBusy}");
    expect(attention).toContain("busy={discardDraftBusy()}\n            disabled={props.busy && !discardDraftBusy()}");
    expect(attention).toContain("busy={cancelUninstallBusy()}\n                    disabled={props.busy && !cancelUninstallBusy()}");
    expect(attention).toContain("busy={uninstallNowBusy()}\n                        disabled={props.busy && !uninstallNowBusy()}");
    expect(attention).toContain('busy={props.startingAction === "continue_revision"}\n                  disabled={props.busy && props.startingAction !== "continue_revision"}');
    expect(attention).toContain('busy={props.startingAction === "continue_revision"}\n                    disabled={(props.busy && props.startingAction !== "continue_revision") || revisionWaits()}');
    expect(attention).not.toContain("disabled={props.screenRetryBusy}");
    expect(attention).not.toContain("disabled={props.busy || props.dismissBusy}");
    expect(attention).not.toContain("disabled={props.busy || props.uninstallBusy}");
    expect(attention).not.toContain("disabled={props.uninstallBusy}");
  });
});

describe("Wave 12A.6: AppVersionSection and AppReAdoptionInputs hardening", () => {
  const workspace = read("views/app/AppManageWorkspace.tsx");
  const version = read("views/app/AppVersionSection.tsx");
  const reAdoption = read("views/app/AppReAdoptionInputs.tsx");

  test("AppVersionSection keeps autoUpdate focusable while saving, wires busy on Check/Rollback/Pin, and keeps Retry mounted", () => {
    const reviewBindings = workspace.replace(/\s+/gu, " ");
    for (const target of ["re_adoption", "module-secret-rotation"]) {
      expect(reviewBindings).toContain(
        `onReview={(create, privateInput) => startReview("version", "update", create, { restartable: false, target: "${target}", ...(privateInput ? { privateInput: true } : {}), })}`,
      );
    }
    expect(version).toContain('props.startingTarget === "pin"');
    expect(version).toContain('props.startingTarget === "update" && requestedAction() === "pin"');
    expect(version).toContain('props.starting && props.startingTarget === "update" && requestedAction() !== "pin"');
    expect(version).not.toContain('!props.startingTarget?.startsWith("rollback:")');
    expect(version).toContain("disabled={autoUpdateBlocked()}");
    expect(version).toContain("if (props.autoUpdateBusy || autoUpdateBlocked())");
    expect(version).toContain('aria-disabled={props.autoUpdateBusy || autoUpdateBlocked() ? "true" : undefined}');
    expect(version).toContain('aria-busy={props.autoUpdateBusy ? "true" : undefined}');
    expect(version).toContain('data-testid="app-auto-update-saving"');
    expect(version).toContain('role="status"');
    expect(version).toContain("busy={props.autoUpdateBusy}\n            onClick={props.onCheckAutoUpdate}");
    expect(version).toContain("busy={rollbackBusy(version.id)}\n                          disabled={props.reviewBusy && !rollbackBusy(version.id)}");
    expect(version.replace(/\s+/gu, " ")).toContain(
      "busy={pinBusy()} disabled={(props.reviewBusy && !pinBusy()) || !props.revisionReady || !requestedRef().trim()}",
    );
    expect(version).toContain("when={!props.stateVersionsLoading || props.stateVersions.length > 0 || props.stateVersionsFailed}");
    expect(version).toContain("busy={props.stateVersionsLoading}");
  });

  test("AppReAdoptionInputs records per-field validation errors, clears them in edit(), and wires Read/Submit busy", async () => {
    const solid = await loadSolid();
    const formSource = between(reAdoption, "  const [context, setContext]", "\n  const renderVariable =");

    let submittingDuringReview: boolean | undefined;
    const harness = solid.createRoot((dispose) => {
      const props = {
        capsuleId: "capsule_a",
        revisionPlanId: "revision_1",
        principalId: "person_a",
        busy: false,
        onReview: async () => {
          submittingDuringReview = controller.submitting();
        },
        onChanged: () => {},
      };
      const controller = new Function(
        "props",
        "createEffect",
        "createSignal",
        "on",
        "onCleanup",
        "getCapsuleInstallConfigReAdoptionContext",
        "friendlyError",
        "t",
        "buildReAdoptionInputs",
        "buildReAdoptionModuleSecrets",
        "prepareSecretRevisionInputs",
        "randomUuid",
        "initialReAdoptionDrafts",
        "createReAdoptionPlanSubmission",
        "ControlApiError",
        "reAdoptionRevisionFromError",
        `${transpile(formSource)}; return { read, submit, edit, fieldErrors, error, submitting };`,
      )(
        props,
        solid.createEffect,
        solid.createSignal,
        solid.on,
        solid.onCleanup,
        async () => reAdoptionContext(),
        (cause: unknown) => ({ message: cause instanceof Error ? cause.message : "err" }),
        (key: string) => key,
        buildReAdoptionInputs,
        buildReAdoptionModuleSecrets,
        prepareSecretRevisionInputs,
        () => crypto.randomUUID(),
        initialReAdoptionDrafts,
        createReAdoptionPlanSubmission,
        ControlApiError,
        reAdoptionRevisionFromError,
      );
      return { controller, dispose };
    });

    try {
      await harness.controller.read();
      // Required `release_note` starts empty -> submit records per-field error and form error.
      await harness.controller.submit();
      expect(harness.controller.fieldErrors()).toEqual({ release_note: "missing" });
      expect(harness.controller.error()).toBe("app.reAdoption.invalid");

      // Editing `release_note` clears both its per-field error and the form-level validation error.
      harness.controller.edit("release_note", { mode: "set", text: "v2-ready" });
      expect(harness.controller.fieldErrors()).toEqual({});
      expect(harness.controller.error()).toBeUndefined();

      // Invalid JSON marks `json_value` as invalid; editing clears it.
      harness.controller.edit("json_value", { mode: "set", text: "{bad" });
      await harness.controller.submit();
      expect(harness.controller.fieldErrors()).toEqual({ json_value: "invalid" });
      expect(harness.controller.error()).toBe("app.reAdoption.invalid");
      harness.controller.edit("json_value", { mode: "set", text: "{}" });
      expect(harness.controller.fieldErrors()).toEqual({});
      expect(harness.controller.error()).toBeUndefined();

      // Valid submit sets local submitting() during onReview and clears it after.
      expect(harness.controller.submitting()).toBe(false);
      await harness.controller.submit();
      expect(submittingDuringReview).toBe(true);
      expect(harness.controller.submitting()).toBe(false);
    } finally {
      harness.dispose();
    }

    expect(reAdoption).toContain("disabled={!canRead() && !reading()}");
    expect(reAdoption).toContain("error={fieldError()}");
    expect(reAdoption).toContain('invalid={isInvalid() && draft()?.mode !== "set"}');
    expect(reAdoption).toContain("invalid={isInvalid()}");
    expect(reAdoption).toContain(
      "busy={submitting()}\n            disabled={(props.busy && !submitting()) || reading() || Boolean(current().blockedReason) || Boolean(completedPlanId()) ||" +
        '\n              (props.target === "current" && current().moduleSecretInputRequired !== true && !replaceModuleSecrets()) ||' +
        '\n              (props.target === "current" && !(current().moduleSecretInputs?.length))}',
    );
  });
});

describe("Wave 12A.7: AppPhoneSection, AppUninstallConnectionRecovery, and AppCreatedSection hardening", () => {
  const phone = read("views/app/AppPhoneSection.tsx");
  const recovery = read("views/app/AppUninstallConnectionRecovery.tsx");
  const created = read("views/app/AppCreatedSection.tsx");

  test("AppPhoneSection restores focus on Cancel/Escape, focuses checkbox + announces cleared state on Forget, and uses busy on Share/Copy", () => {
    expect(phone).toContain("unverifiedTrigger.focus({ preventScroll: true })");
    expect(phone).toContain('if (event.key === "Escape" && !isImeComposing(event))');
    expect(phone).toContain("onClick={cancelUnverifiedConfirm}");
    expect(phone).toContain("rememberCheckbox.focus({ preventScroll: true })");
    expect(phone).toContain("setRememberClearedScreen(screenIdentity())");
    expect(phone).toContain("const rememberCleared = () => rememberClearedScreen() === screenIdentity();");
    expect(phone).toContain('busy={busyAction() === "share"}');
    expect(phone).toContain('busy={busyAction() === "copy"}');
    expect(phone).not.toContain("disabled={busy()}");
  });

  test("AppUninstallConnectionRecovery provides Cancel with opener focus restore, moves focus on open, and keeps Retry/Refresh mounted with busy", () => {
    expect(recovery).toContain('data-testid="app-uninstall-recovery-cancel"');
    expect(recovery).toContain("openerButton.focus({ preventScroll: true })");
    expect(recovery).toContain("const focusOpenedPicker = () =>");
    expect(recovery).toContain(
      "if (inventory.loading && !available() && !inventory.error) {\n      pickerContainer.focus({ preventScroll: true });\n      return;\n    }",
    );
    expect(recovery).toContain('if (event.key !== "Escape" || isImeComposing(event) || checking()) return;');
    // Error branch precedes initial loading fallback so Retry stays mounted with busy.
    expect(recovery.indexOf("<Match when={inventory.error}>")).toBeLessThan(
      recovery.indexOf("<Match when={inventory.loading && !available()}>"),
    );
    expect(recovery).toContain("busy={inventory.loading}\n              onClick={() => void refetch()}");
    expect(recovery).toContain("busy={inventory.loading}\n            disabled={props.disabled || checking()}\n            onClick={refreshConnections}");
    expect(recovery).not.toContain("untrack(() => inventory.latest)");
    expect(recovery).toContain("hasInventory() ? inventory.latest : undefined");
  });

  test("AppCreatedSection keeps Inventory/Cost error rows mounted with busy during retry and restores focus on recovery", () => {
    expect(created.indexOf("<Match when={props.inventoryFailed && !props.inventory}>")).toBeLessThan(
      created.indexOf("<Match when={props.inventoryLoading && !props.inventory}>"),
    );
    expect(created).toContain("busy={props.inventoryLoading}");
    expect(created).toContain("busy={props.usageLoading}");
    expect(created).toContain("busy={props.hostedLoading}");
    expect(created).toContain("const restoreFocusIfLost =");
    expect(created).toContain('document.getElementById("created-title")');
    expect(created).toContain("<h3 ref={costHeadingRef} tabindex=\"-1\">");
    expect(created).toContain("<h3 ref={hostedHeadingRef} tabindex=\"-1\">");
  });
});
