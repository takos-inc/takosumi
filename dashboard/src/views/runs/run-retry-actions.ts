import type { InitialRetryOffer } from "../../lib/initial-retry-offer.ts";
import { getCapsule, abandonUnappliedCapsule } from "../../lib/control-api-apps.ts";
import { getInstallConfig, getSource } from "../../lib/control-api-source-read.ts";
import type { Run } from "../../lib/control-api-core.ts";
import { appendAppHandoff, type AppHandoff } from "../../lib/app-handoff.ts";
import { installReturnPathFromPrefill } from "../../lib/install-return-context.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";
import { defaultRetryPlanApi, previewRetryChange, retryPlanForRun } from "../../lib/run-retry.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { AppExecutionReviewCancelled } from "../../lib/app-execution-review.ts";
import type { RevisionPlanAttemptStore } from "../../lib/revision-plan-attempt.ts";
import type { ConfirmDialogOptions } from "../../lib/confirm-dialog.ts";
import { t } from "../../i18n/index.ts";

export interface PendingRestartSnapshot {
  readonly path: string;
  readonly sourceId: string;
  readonly installConfigId: string;
  readonly isCurrent: () => boolean;
}

export interface RestartConfirmationHandle {
  readonly controller: AbortController;
  readonly isCurrent: () => boolean;
}

export async function runRestartFailedInitialPlan(input: {
  readonly currentRun: Run;
  readonly instId: string;
  readonly isCurrent: () => boolean;
  readonly canContinue: () => boolean;
  readonly isRouting: () => boolean;
  readonly guardRunDispatch: () => void;
  readonly leavingReview: DOMException;
  readonly getPendingRestart: () => PendingRestartSnapshot | undefined;
  readonly setPendingRestart: (next: PendingRestartSnapshot | undefined) => void;
  readonly getRestartConfirmation: () => RestartConfirmationHandle | undefined;
  readonly setRestartConfirmation: (next: RestartConfirmationHandle | undefined) => void;
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  readonly clearWorkspaceProjectionCaches: (workspaceId: string | undefined) => void;
  readonly appHandoff: () => AppHandoff | undefined;
  readonly withAppHistoryOrigin: (path: string) => string;
  readonly navigate: (path: string) => void;
}): Promise<void> {
  const { currentRun, instId, isCurrent, canContinue } = input;
  if (
    !currentRun ||
    !instId ||
    currentRun.type !== "plan" ||
    !isTerminalRunStatus(currentRun.status) ||
    currentRun.status === "succeeded"
  ) {
    throw new Error(t("run.restartLatestSourceUnavailable"));
  }
  if (!canContinue()) return;

  try {
    // The old Run and immutable snapshot remain in history. The server
    // atomically checks that only the never-applied app is abandoned.
    const currentCapsule = await getCapsule(instId, { isCurrent, cache: "no-store" });
    if (!canContinue()) return;
    if (
      currentCapsule.id !== instId ||
      currentCapsule.workspaceId !== currentRun.workspaceId ||
      currentCapsule.currentStateGeneration !== 0 ||
      currentCapsule.currentStateVersionId ||
      !currentCapsule.sourceId
    ) {
      throw new Error(t("run.restartLatestSourceUnavailable"));
    }
    // A completed abandonment can retire its source before the browser
    // receives the response. Retry with the prefill from this Run and session.
    let restartPath: string | undefined;
    const pendingRestart = input.getPendingRestart();
    if (currentCapsule.status === "destroyed" && pendingRestart?.isCurrent() &&
      pendingRestart.sourceId === currentCapsule.sourceId &&
      pendingRestart.installConfigId === currentCapsule.installConfigId) {
      restartPath = pendingRestart.path;
    } else {
      const [source, installConfig] = await Promise.all([
        getSource(currentCapsule.sourceId, { isCurrent }),
        getInstallConfig(currentCapsule.installConfigId, { isCurrent }),
      ]);
      if (!canContinue()) return;
      restartPath = installReturnPathFromPrefill({
        git: source.url,
        sourcePath: source.defaultPath,
        ...(installConfig.modulePath ? { path: installConfig.modulePath } : {}),
        name: currentCapsule.name,
      });
    }
    if (!restartPath) {
      throw new Error(t("run.restartLatestSourceUnavailable"));
    }

    const pending = { controller: new AbortController(), isCurrent: canContinue };
    input.setRestartConfirmation(pending);
    const accepted = await input.confirm({
      title: t("run.restartLatestSourceConfirm.title"),
      message: t("run.restartLatestSourceConfirm.message", { name: currentCapsule.name }),
      confirmText: t("run.restartLatestSource"),
      cancelText: t("common.cancel"),
      danger: true,
      signal: pending.controller.signal,
    });
    if (input.getRestartConfirmation() === pending) input.setRestartConfirmation(undefined);
    if (!accepted || !canContinue()) return;

    // After a dropped response the server may report alreadyDeleted; the
    // destroyed projection is still required before navigation.
    const restart = { path: restartPath, sourceId: currentCapsule.sourceId,
      installConfigId: currentCapsule.installConfigId, isCurrent };
    const abandoned = await abandonUnappliedCapsule({
      id: currentCapsule.id,
      workspaceId: currentCapsule.workspaceId,
    }, {
      isCurrent,
      beforeDispatch: () => {
        input.guardRunDispatch();
        input.setPendingRestart(restart);
      },
    });
    if (!isCurrent()) return;
    if (!abandoned) {
      throw new Error(t("run.restartLatestSourceUnavailable"));
    }
    input.clearWorkspaceProjectionCaches(currentCapsule.workspaceId);
    if (input.isRouting()) return;
    input.setPendingRestart(undefined);
    input.navigate(
      input.withAppHistoryOrigin(
        appendAppHandoff(restartPath, input.appHandoff()) ?? restartPath,
      ),
    );
  } catch (cause) {
    if (cause !== input.leavingReview && isCurrent()) throw cause;
  }
}

export async function runRetryPlan(input: {
  readonly offer?: InitialRetryOffer;
  readonly currentRun: Run;
  readonly instId: string;
  readonly isCurrent: () => boolean;
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  readonly revisionRetryAttempts: RevisionPlanAttemptStore;
  readonly rollbackAttemptKeys: Map<string, string>;
  readonly rollbackScope: () => readonly [subject: string, accountId: string, viewId: string];
  readonly appHandoff: () => AppHandoff | undefined;
  readonly withAppHistoryOrigin: (path: string) => string;
  readonly navigate: (path: string) => void;
}): Promise<void> {
  const { currentRun, instId, isCurrent, revisionRetryAttempts, rollbackAttemptKeys } = input;
  const retryApi = defaultRetryPlanApi(revisionRetryAttempts, rollbackAttemptKeys, input.rollbackScope);
  try {
    const capsule = await getCapsule(instId, { isCurrent, cache: "no-store" });
    if (!isCurrent()) return;
    const change = input.offer ? undefined : await previewRetryChange(currentRun, capsule, retryApi, isCurrent);
    if (!isCurrent()) return;
    // The app's version screen rechecks its exact execution destination and
    // price review before a revision. The generic Run retry has no such proof.
    if (change?.kind === "revision") {
      const base = input.withAppHistoryOrigin(appPageHref(instId));
      input.navigate(`${appendAppHandoff(base, input.appHandoff()) ?? base}#version`);
      return;
    }
    const newRunId = await retryPlanForRun(currentRun, capsule, retryApi, isCurrent, { confirm: input.confirm }, input.offer);
    if (newRunId && isCurrent()) {
      input.navigate(
        input.withAppHistoryOrigin(
          appendAppHandoff(`/runs/${newRunId}`, input.appHandoff()) ?? `/runs/${newRunId}`,
        ),
      );
    }
  } catch (cause) {
    if (cause instanceof AppExecutionReviewCancelled) return;
    if (isCurrent()) throw cause;
  }
}
