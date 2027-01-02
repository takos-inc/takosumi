import "./app-page-panes.css";
import { createResource, ErrorBoundary, type JSX, lazy, onCleanup, onMount, Show, Suspense } from "solid-js";
import type { DestroyProviderConnectionReplacement } from "takosumi-contract";
import LazySectionError from "../../components/LazySectionError.tsx";
import { Button } from "../../components/ui/index.ts";
import {
  type CapsuleAppAction,
  type CapsuleAppView,
  extractRunId,
  type PublicStateVersion,
  type Run,
  type RunType,
} from "../../lib/control-api-core.ts";
import { createCapsuleDestroyRecoveryPlan, getStateVersion } from "../../lib/control-api-apps.ts";
import { AppExecutionReviewCancelled, withAppExecutionReview } from "../../lib/app-execution-review.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { findSourceSnapshotsByIds } from "../../lib/control-api-install.ts";
import { getRun } from "../../lib/control-api-runs.ts";
import { openableScreens, versionLabel } from "../../lib/app-page.ts";
import { appUninstallRecoveryMode, readUninstallPreflight } from "../../lib/capsule-uninstall.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { routeModule } from "../../lib/route-module.ts";
import {
  holdUninstallReview,
  isUninstallReviewHeld,
  reservedUninstallReview,
} from "../../lib/uninstall-review-hold.ts";
import { ensurePageMessages, t } from "../../i18n/index.ts";
import type { ReviewPurpose, UninstallConnectionReviewStage } from "../new/InstallExecution.tsx";
import type { AppManagementReads } from "./app-management-reads.ts";
import { RelativeTime } from "./app-ui.tsx";
import type { RemovalReceipt, SwitchableRemovalReview } from "./app-uninstall-actions.ts";

const loadRunReviewMessages = () => ensurePageMessages("run-review");
const loadInstallExecutionMessages = async (): Promise<void> => {
  await Promise.all([
    ensurePageMessages("install"),
    ensurePageMessages("run-review"),
    ensurePageMessages("runs"),
  ]);
};
const InstallExecution = lazy(routeModule(() => import("../new/InstallExecution.tsx"), loadInstallExecutionMessages));
const AppUninstallFlow = lazy(routeModule(() => import("./AppUninstallFlow.tsx"), loadRunReviewMessages));
const AppUninstallConnectionRecovery = lazy(routeModule(() => import("./AppUninstallConnectionRecovery.tsx")));

export type ReviewSection = "attention" | "version" | "settings";

export interface ActiveReview {
  readonly section: ReviewSection;
  readonly purpose: ReviewPurpose;
  readonly planRunId: string;
  /** A run to follow first (an Apply already under way). */
  readonly initialRunId?: string;
  /** Recreates the same request when its review fails. */
  readonly restart?: () => Promise<string | null | undefined>;
  /** Opened because the server reported work in progress, not by a click. */
  readonly auto?: boolean;
  /** True only when the owner just confirmed the 1-confirm seamless uninstall dialog. */
  readonly seamless?: true;
}

function RollbackReviewVersions(props: {
  readonly current?: string;
  readonly targetId: string;
  readonly snapshotId?: string;
  readonly sourceId?: string | null;
  readonly capsuleId: string;
  readonly workspaceId?: string;
  readonly label?: string;
  readonly knownTarget?: PublicStateVersion;
  readonly readScope: () => ReturnType<AppManagementReads["readOptions"]>;
}): JSX.Element {
  const request = new AbortController();
  onCleanup(() => request.abort());
  const ownsRun = (run: Run) => run.capsuleId === props.capsuleId && run.workspaceId === props.workspaceId;
  const [target] = createResource(() => props.targetId, async (id) => {
    const scope = { ...props.readScope(), cache: "no-store" as const, signal: request.signal };
    const source = props.sourceId;
    const snapshotLabel = async (snapshotId: string | undefined) => {
      if (!source || !snapshotId) return undefined;
      const [snapshot] = await findSourceSnapshotsByIds(source, [snapshotId], scope).catch(() => []);
      return versionLabel(snapshot?.ref, snapshot?.resolvedCommit);
    };
    const pinnedLabel = props.label ?? await snapshotLabel(props.snapshotId);
    if (pinnedLabel) return { label: pinnedLabel };
    const target = props.knownTarget ?? await getStateVersion(id, scope).catch(() => undefined);
    const version = target?.id === id && target?.capsuleId === props.capsuleId &&
      target?.workspaceId === props.workspaceId ? target : undefined;
    if (props.snapshotId || !version) return { version };
    const run = await getRun(version.createdByRunId, scope).catch(() => undefined);
    if (!run || !ownsRun(run)) return { version };
    if (run.sourceSnapshotId || !run.planRunId) return { version, label: await snapshotLabel(run.sourceSnapshotId) };
    const plan = await getRun(run.planRunId, scope).catch(() => undefined);
    return { version, label: plan && ownsRun(plan) ? await snapshotLabel(plan.sourceSnapshotId) : undefined };
  });
  const label = () => props.label ?? readyOrUndefined(target)?.label;
  const version = () => props.knownTarget ?? readyOrUndefined(target)?.version;
  return (
    <dl class="ap-facts" data-testid="app-rollback-versions">
      <div>
        <dt>{t("app.version.current")}</dt>
        <dd><Show when={props.current} fallback={t("app.version.unknown")}>{(value) => <code>{value()}</code>}</Show></dd>
      </div>
      <div>
        <dt>{t("app.version.rollbackTarget")}</dt>
        <dd>
          <Show when={label()} fallback={
            <Show when={version()} fallback={t("app.version.previousUnnamed")}>
              {(value) => <RelativeTime iso={value().createdAt} />}
            </Show>
          }>{(value) => <code>{value()}</code>}</Show>
        </dd>
      </div>
    </dl>
  );
}

export interface AppReviewPanelController {
  readonly capsuleId: () => string;
  readonly workspaceId: () => string | undefined;
  readonly sourceId: () => string | null | undefined;
  readonly app: () => CapsuleAppView | undefined;
  readonly appViewLoading: () => boolean;
  readonly ownsPage: () => boolean;
  readonly hasSettingsDraft: () => boolean;
  readonly isOwner: () => boolean;
  readonly starting: () => { readonly section: ReviewSection; readonly action?: CapsuleAppAction | "continue_revision" } | undefined;
  readonly uninstallBusy: () => boolean;
  readonly uninstallScope: () => string;
  readonly getUninstallEpoch: () => number;
  readonly review: () => ActiveReview | undefined;
  readonly setReview: (next: ActiveReview | undefined) => void;
  readonly checkingUninstallReview: () => { readonly review: ActiveReview } | undefined;
  readonly setCheckingUninstallReview: (next: { readonly review: ActiveReview } | undefined) => void;
  readonly policyReasonsOnCard: (runId: string) => boolean;
  readonly versionLabels: () => ReadonlyMap<string, string>;
  readonly stateVersionList: () => readonly PublicStateVersion[];
  readonly readScope: () => ReturnType<AppManagementReads["readOptions"]>;
  readonly refetchApp: AppManagementReads["refetchApp"];
  readonly startReview: (
    section: ReviewSection,
    purpose: ReviewPurpose,
    create: (isCurrent: () => boolean) => Promise<string | null | undefined>,
    options?: {
      readonly restartable?: boolean;
      readonly action?: CapsuleAppAction | "continue_revision";
      readonly isCurrent?: () => boolean;
      readonly replaceReview?: { readonly previous: ActiveReview; readonly hold: () => ReturnType<typeof holdUninstallReview> | undefined };
    },
  ) => Promise<void>;
  readonly matchesUninstallReplacementRows: (
    view: CapsuleAppView,
    replacements: readonly DestroyProviderConnectionReplacement[],
  ) => boolean;
  readonly uninstallReviewScope: (planRunId: string) => readonly [string | undefined, string | undefined, string | undefined, string, string];
  readonly switchableUninstallReview: (view: CapsuleAppView | undefined) => SwitchableRemovalReview | undefined;
  readonly reservedRemovalControl: (readReceipt: () => RemovalReceipt | undefined) => JSX.Element;
  readonly refreshUnconfirmedUninstallReview: (held?: ActiveReview) => void;
  readonly openRunReview: (runId: string, runType: RunType) => void;
  readonly onForceRemove?: () => void;
  readonly navigate: (path: string) => void;
  readonly sectionLoading: () => JSX.Element;
}

export default function AppReviewPanel(props: {
  readonly active: ActiveReview;
  readonly controller: AppReviewPanelController;
  readonly onDone: () => void;
  readonly onDiscard?: () => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const active = () => props.active;
  const ctrl = props.controller;
  const { confirm } = useConfirmDialog();
  const errorFallback = (closeable: boolean) => (error: unknown, retry: () => void) => (
    <LazySectionError
      error={error}
      retry={retry}
      testId="app-review-chunk-error"
      logLabel="[dashboard] App review panel error"
      hasDraft={ctrl.hasSettingsDraft}
      current={ctrl.ownsPage}
      {...(closeable ? { onClose: props.onClose, closeLabel: t("app.review.close") } : {})}
    />
  );

  const uninstallReviewBlockedReason = () => {
    const current = ctrl.review();
    if (current?.purpose !== "uninstall") return;
    if (ctrl.checkingUninstallReview()?.review === current || ctrl.starting()?.action === "uninstall_now") {
      return t("app.review.loading");
    }
    if (ctrl.switchableUninstallReview(ctrl.app())) return t("app.uninstall.reviewReplaced");
    if (isUninstallReviewHeld(ctrl.uninstallReviewScope(current.planRunId))) {
      return t("app.uninstall.replacementReviewUnconfirmed");
    }
  };
  const heldRemovalDetails = (held: ActiveReview) => {
    const canOpen = () => ctrl.review() === held && ctrl.checkingUninstallReview()?.review !== held &&
      ctrl.isOwner() && !ctrl.starting() && !ctrl.uninstallBusy() &&
      !ctrl.switchableUninstallReview(ctrl.app()) && isUninstallReviewHeld(ctrl.uninstallReviewScope(held.planRunId));
    return canOpen() ? () => {
      if (canOpen()) ctrl.navigate(`/runs/${encodeURIComponent(held.planRunId)}`);
    } : undefined;
  };
  const heldRemovalReceipt = (held: ActiveReview) =>
    ctrl.review() === held ? reservedUninstallReview(ctrl.uninstallReviewScope(held.planRunId)) : undefined;

  const uninstallReviewRecovery = (
    heldReview: ActiveReview,
    runId: string,
    mode: UninstallConnectionReviewStage,
    disabled?: () => boolean,
  ) => {
    const scope = ctrl.uninstallScope();
    const epoch = ctrl.getUninstallEpoch();
    const preflight = { review: heldReview };
    let mounted = true;
    onCleanup(() => { mounted = false; });
    const isCurrent = () => mounted && ctrl.ownsPage() && ctrl.isOwner() && ctrl.uninstallScope() === scope &&
      ctrl.getUninstallEpoch() === epoch && ctrl.review() === heldReview && (mode === "failed" || heldReview.planRunId === runId);
    const reviewedApp = (view: CapsuleAppView | null | undefined) => {
      if (!view?.applied || view.capsuleId !== ctrl.capsuleId() || view.workspaceId !== ctrl.workspaceId() ||
        view.progress.run || view.progress.revisionPreparing || view.latestRun?.id !== runId) return;
      if (mode === "failed") return appUninstallRecoveryMode(view) === "failed" ? view : undefined;
      if (mode === "before_approval" && !view.uninstall.recoveryConnectionIds?.length) return;
      return view.progress.review?.runType === "destroy_plan" && view.progress.review.runId === runId &&
        view.latestRun.type === "destroy_plan" &&
        view.latestRun.status === (mode === "before_approval" ? "waiting_approval" : "succeeded")
        ? view
        : undefined;
    };
    onMount(() => {
      // The approval or just-failed Run can arrive before the app view catches up.
      if (isCurrent() && (mode === "failed" || !reviewedApp(ctrl.app()))) {
        void Promise.resolve(ctrl.refetchApp({ isCurrent })).catch(() => {});
      }
    });
    return (
      <Show when={isCurrent() && reviewedApp(ctrl.app())}>
        {(view) => (
          <ErrorBoundary fallback={errorFallback(false)}>
            <Suspense fallback={ctrl.sectionLoading()}>
              <AppUninstallConnectionRecovery
                app={view()}
                mode={mode}
                disabled={ctrl.starting() !== undefined || ctrl.uninstallBusy() || disabled?.() === true}
                onCheckingChange={(checking) => {
                  if (checking && isCurrent()) ctrl.setCheckingUninstallReview(preflight);
                  else if (ctrl.checkingUninstallReview() === preflight) ctrl.setCheckingUninstallReview(undefined);
                }}
                onReview={(replacements) => {
                  if (disabled?.() || !isCurrent() || !reviewedApp(ctrl.app())) return;
                  let reviewHold: ReturnType<typeof holdUninstallReview> | undefined;
                  void ctrl.startReview("attention", "uninstall", async () => {
                    const fresh = reviewedApp(await readUninstallPreflight(async (readScope) => await ctrl.refetchApp(readScope), { isCurrent }));
                    if (!isCurrent() || !fresh || !ctrl.matchesUninstallReplacementRows(fresh, replacements)) {
                      throw new Error(t("app.uninstall.replacementAppliedEvidenceUnavailable"));
                    }
                    try {
                      return await withAppExecutionReview({
                        action: "destroy-plan", capsuleId: fresh.capsuleId, isCurrent, confirm,
                        send: async (approvalHeader) => extractRunId(await createCapsuleDestroyRecoveryPlan(
                          fresh.capsuleId, replacements, {
                            isCurrent,
                            beforeDispatch: () => { reviewHold = holdUninstallReview(ctrl.uninstallReviewScope(heldReview.planRunId)); },
                            ...(approvalHeader ? { headers: { "X-Takosumi-Execution-Approval": approvalHeader } } : {}),
                          })),
                      });
                    } catch (cause) {
                      if (cause instanceof AppExecutionReviewCancelled) reviewHold?.release();
                      throw cause;
                    }
                  }, {
                    restartable: false,
                    action: "uninstall_now",
                    replaceReview: { previous: heldReview, hold: () => reviewHold },
                    isCurrent,
                  });
                }}
              />
            </Suspense>
          </ErrorBoundary>
        )}
      </Show>
    );
  };

  return (
    <>
      <Show when={!ctrl.starting() && active().purpose === "uninstall" && isUninstallReviewHeld(ctrl.uninstallReviewScope(active().planRunId))}>
        {ctrl.reservedRemovalControl(() => heldRemovalReceipt(active()))}
        <Show when={ctrl.switchableUninstallReview(ctrl.app())} fallback={
          <Button type="button" variant="secondary" busy={ctrl.appViewLoading()}
            onClick={() => ctrl.refreshUnconfirmedUninstallReview(active())}>
            {t("common.refresh")}
          </Button>
        }>
          {(latest) => (
            <Button type="button" variant="secondary" onClick={() => ctrl.openRunReview(latest().runId, latest().runType)}>
              {t("app.uninstall.openLatestReview")}
            </Button>
          )}
        </Show>
      </Show>
      <Show
        when={active().purpose === "uninstall" && active().seamless}
        fallback={
          <ErrorBoundary fallback={errorFallback(true)}>
            <Suspense fallback={<p class="ap-muted" role="status">{t("app.review.loading")}</p>}>
              <InstallExecution
                purpose={active().purpose}
                recoveringSavedState={ctrl.app()?.status === "error" && ctrl.app()?.applied}
                canStillOpen={(run) => {
                  const view = ctrl.app();
                  return ctrl.ownsPage() && view?.capsuleId === run.capsuleId &&
                    view?.workspaceId === run.workspaceId && view?.status === "active" && view.applied &&
                    view.problems.some(problem => problem.runId === run.id && problem.dismissible) &&
                    openableScreens(view.screens).length > 0;
                }}
                canCancelRecovery={(plan) => {
                  const view = ctrl.app();
                  return ctrl.ownsPage() && ctrl.isOwner() && ctrl.review() === active() &&
                    plan.id === active().planRunId && plan.workspaceId === ctrl.workspaceId() &&
                    plan.capsuleId === ctrl.capsuleId() && view?.latestRun?.id === plan.id &&
                    view.latestRun.status === "waiting_approval" &&
                    view.progress.review?.runId === plan.id && !view.progress.run && !view.progress.revisionPreparing;
                }}
                planRunId={active().planRunId}
                {...(active().initialRunId ? { initialRunId: active().initialRunId! } : {})}
                capsuleId={ctrl.capsuleId()}
                isAppCurrent={ctrl.ownsPage}
                showPolicyReasons={!ctrl.policyReasonsOnCard(active().planRunId)}
                reviewContext={(run) => (
                  <Show when={run.origin?.kind === "rollback" && run.capsuleId === ctrl.capsuleId() &&
                    run.workspaceId === ctrl.workspaceId() ? run.origin.stateVersionId : undefined} keyed>
                    {(targetId) => <RollbackReviewVersions
                      current={versionLabel(ctrl.app()?.version.current?.ref, ctrl.app()?.version.current?.commit)}
                      targetId={targetId}
                      snapshotId={run.sourceSnapshotId}
                      sourceId={ctrl.sourceId()}
                      capsuleId={ctrl.capsuleId()}
                      workspaceId={ctrl.workspaceId()}
                      label={ctrl.versionLabels().get(targetId)}
                      knownTarget={ctrl.stateVersionList().find((version) => version.id === targetId)}
                      readScope={ctrl.readScope}
                    />}
                  </Show>
                )}
                onDone={props.onDone}
                blockedReason={uninstallReviewBlockedReason()}
                // Details can change during submission without remounting the connection recovery.
                onOpenHeldRemovalDetails={active().purpose === "uninstall" ? heldRemovalDetails(active()) : undefined}
                {...(active().purpose === "uninstall" ? {
                  uninstallConnectionScope: ctrl.uninstallScope(),
                  uninstallConnectionRecovery: (runId: string, stage: UninstallConnectionReviewStage, disabled?: () => boolean) =>
                    uninstallReviewRecovery(active(), runId, stage, disabled),
                } : {})}
                {...(props.onDiscard ? { onDiscard: props.onDiscard } : {})}
                onClose={props.onClose}
                {...(active().restart
                  ? {
                      onRestart: async () => {
                        const forCapsule = ctrl.capsuleId();
                        const current = active();
                        const restarted = await current.restart!();
                        if (restarted && ctrl.capsuleId() === forCapsule && ctrl.review() === current) {
                          // A restarted review follows its new Plan from the start.
                          ctrl.setReview({
                            section: current.section,
                            purpose: current.purpose,
                            planRunId: restarted,
                            ...(current.restart ? { restart: current.restart } : {}),
                          });
                        }
                      },
                      restartLabel: t("app.review.retry"),
                      restartingNote: t("app.version.preparing"),
                    }
                  : {})}
              />
            </Suspense>
          </ErrorBoundary>
        }
      >
        <ErrorBoundary fallback={errorFallback(true)}>
          <Suspense fallback={ctrl.sectionLoading()}>
            <AppUninstallFlow
              planRunId={active().planRunId}
              {...(active().initialRunId ? { initialRunId: active().initialRunId! } : {})}
              capsuleId={ctrl.capsuleId()}
              isAppCurrent={ctrl.ownsPage}
              blockedReason={uninstallReviewBlockedReason()}
              uninstallConnectionScope={ctrl.uninstallScope()}
              uninstallConnectionRecovery={(runId, stage, disabled) =>
                uninstallReviewRecovery(active(), runId, stage, disabled)}
              onDone={props.onDone}
              onClose={props.onClose}
              {...(ctrl.onForceRemove ? { onForceRemove: ctrl.onForceRemove } : {})}
            />
          </Suspense>
        </ErrorBoundary>
      </Show>
    </>
  );
}
