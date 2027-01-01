import { ControlApiError, type CapsuleAppView, type SourceSnapshot } from "../../lib/control-api-core.ts";
import { resumeCapsuleConfigurationPlan, setCapsuleAutoUpdate } from "../../lib/control-api-apps.ts";
import {
  advanceGitInstallPlan,
  advanceGitRevisionPlan,
  findSourceSnapshotsByIds,
  requireReviewableRevisionPlan,
  revisionCheckStarted,
} from "../../lib/control-api-install.ts";
import { getInstallConfig } from "../../lib/control-api-source-read.ts";
import { releaseObservedRevisionPlanAttempt } from "../../lib/revision-plan-attempt.ts";
import { defaultRetryPlanApi, previewRetryChange, retryPlanForRun } from "../../lib/run-retry.ts";
export { initialRetryScope, needsRecoveryQuote } from "../../lib/initial-retry-offer.ts";

export {
  advanceGitInstallPlan,
  advanceGitRevisionPlan,
  defaultRetryPlanApi,
  getInstallConfig,
  previewRetryChange,
  releaseObservedRevisionPlanAttempt,
  requireReviewableRevisionPlan,
  revisionCheckStarted,
  retryPlanForRun,
};
import type { CapsuleRunPage } from "../../lib/control-api-runs.ts";
import { mergeAppHistoryPages } from "../../lib/app-page-details.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { onListInteraction, restoreListFocus } from "../../lib/list-return.ts";
import { t } from "../../i18n/index.ts";
import {
  appendAppHistory,
  type BrowsedHistory,
  historyReturnKey,
  historyReturnOlder,
  readAppHistoryReturn,
  rememberAppHistory,
} from "./app-history-return.ts";
import { type AppManagementReads, isAppReadRefusal } from "./app-management-reads.ts";

export type OwnedOlderHistory = BrowsedHistory & { readonly ownerIsCurrent: () => boolean };

export function executeOpenHistoryRun(input: {
  readonly capsuleId: string;
  readonly owner: string;
  readonly runId: string;
  readonly first: CapsuleRunPage;
  readonly older: OwnedOlderHistory | undefined;
  readonly state: Record<string, unknown> | null;
  readonly viewTop: number;
  readonly href: string;
  readonly navigate: (path: string, options?: { readonly state?: unknown }) => void;
}): void {
  const key = rememberAppHistory(input.state, {
    appId: input.capsuleId,
    owner: input.owner,
    runId: input.runId,
    first: input.first,
    viewTop: input.viewTop,
    ...(input.older ? {
      older: input.older.retained,
      olderReplayPageCount: input.older.overflowPages,
    } : {}),
  });
  try {
    window.history.replaceState({ ...input.state, takosumiAppHistory: key }, "");
  } catch {
    input.navigate(input.href);
    return;
  }
  input.navigate(input.href, { state: { takosumiAppHistory: key } });
}

export async function executeLoadMoreHistory(input: {
  readonly first: CapsuleRunPage;
  readonly cursor: string;
  readonly capsuleId: string;
  readonly reads: AppManagementReads;
  readonly isDisposed: () => boolean;
  readonly getHistoryFirstValue: () => CapsuleRunPage | undefined;
  readonly getHistoryCursor: () => string | undefined;
  readonly getCurrentOlderRuns: () => OwnedOlderHistory | undefined;
  readonly setOlderRuns: (next: OwnedOlderHistory | undefined) => void;
  readonly setMoreBusy: (busy: boolean) => void;
  readonly setMoreError: (message: string | undefined) => void;
  readonly getOlderHistoryRequest: () => AbortController | undefined;
  readonly setOlderHistoryRequest: (controller: AbortController | undefined) => void;
  readonly readOlderPage: (cursor: string, signal: AbortSignal, isCurrent: () => boolean) => Promise<CapsuleRunPage>;
  readonly retireHistory: () => void;
}): Promise<void> {
  const scope = input.reads.readOptions(input.capsuleId);
  const ownerIsCurrent = () => !input.isDisposed() && scope.isCurrent();
  const controller = new AbortController();
  input.setOlderHistoryRequest(controller);
  const isCurrent = () =>
    ownerIsCurrent() && input.first === input.getHistoryFirstValue() && input.getHistoryCursor() === input.cursor;
  input.setMoreBusy(true);
  input.setMoreError(undefined);
  try {
    const page = await input.readOlderPage(input.cursor, controller.signal, isCurrent);
    if (isCurrent()) {
      input.setOlderRuns({ ...appendAppHistory(input.getCurrentOlderRuns(), input.cursor, page), ownerIsCurrent });
    }
  } catch (cause) {
    if (!isCurrent()) return;
    if (isAppReadRefusal(cause)) input.retireHistory();
    else input.setMoreError(friendlyError(cause, t).message);
  } finally {
    if (input.getOlderHistoryRequest() === controller) {
      input.setOlderHistoryRequest(undefined);
      if (!input.isDisposed()) input.setMoreBusy(false);
    }
  }
}

export function startRestoreHistoryReturn(input: {
  readonly state: unknown;
  readonly key: string;
  readonly capsuleId: string;
  readonly owner: string;
  readonly first: { readonly page: CapsuleRunPage; readonly epoch: number; readonly ownerIsCurrent: () => boolean };
  readonly getFirstReady: () => { readonly page: CapsuleRunPage; readonly epoch: number; readonly ownerIsCurrent: () => boolean } | undefined;
  readonly getHistoryReadEpoch: () => number;
  readonly getHistoryOwner: () => string | undefined;
  readonly getLocationState: () => unknown;
  readonly getActiveSection: () => string | undefined;
  readonly ownsPage: () => boolean;
  readonly isDisposed: () => boolean;
  readonly setRestoredEntry: (key: string) => void;
  readonly setRestoredFocus: (key: string) => void;
  readonly setOlderRuns: (next: OwnedOlderHistory | undefined) => void;
  readonly getOlderHistoryRequest: () => AbortController | undefined;
  readonly setOlderHistoryRequest: (controller: AbortController | undefined) => void;
  readonly setMoreBusy: (busy: boolean) => void;
  readonly setMoreError: (message: string | undefined) => void;
  readonly readOlderPage: (cursor: string, signal: AbortSignal, isCurrent: () => boolean) => Promise<CapsuleRunPage>;
  readonly retireHistory: () => void;
}): (() => void) | undefined {
  const saved = readAppHistoryReturn(input.state);
  if (!saved || saved.appId !== input.capsuleId || saved.owner !== input.owner) return;
  input.setRestoredEntry(input.key);
  const older = historyReturnOlder(input.first.page, saved);
  const restored = mergeAppHistoryPages(input.first.page, older);
  const found = restored.runs.some((run) => run.id === saved.runId);
  // A changed boundary means a gap. Leave the fresh first page in place,
  // without appending stale rows or following any saved cursor.
  const remaining = saved.olderReplayPageCount ?? 0;
  if (!found && (!older?.nextCursor || !remaining)) return;

  const stillAuthorized = () =>
    input.first.ownerIsCurrent() &&
    input.first.epoch === input.getHistoryReadEpoch() &&
    input.getHistoryOwner() === input.owner;
  const controller = new AbortController();
  const current = () =>
    !controller.signal.aborted &&
    input.ownsPage() &&
    stillAuthorized() &&
    input.getActiveSection() === "history" &&
    historyReturnKey(input.getLocationState()) === input.key &&
    input.getFirstReady() === input.first;
  let frame = 0;
  const stop = onListInteraction(() => {
    controller.abort();
    cancelAnimationFrame(frame);
    stop();
  });
  const cleanup = () => {
    controller.abort();
    cancelAnimationFrame(frame);
    stop();
  };
  const restoreFocus = () => {
    input.setRestoredFocus(input.key);
    frame = requestAnimationFrame(() => {
      stop();
      if (!current()) return;
      const links = document.querySelectorAll<HTMLAnchorElement>("#history [data-app-history-run]");
      const link = [...links].find((candidate) => candidate.dataset.appHistoryRun === saved.runId);
      if (link) restoreListFocus(link, saved.viewTop);
    });
  };
  const previous = older && { ...older, retained: older, overflowPages: 0, ownerIsCurrent: stillAuthorized };
  if (previous) input.setOlderRuns(previous);
  if (found) {
    restoreFocus();
    return cleanup;
  }
  if (!previous?.nextCursor) return cleanup;

  // A deep selection may exceed the bounded return record. Only follow
  // the already opened continuation, stopping at the selected Run.
  input.getOlderHistoryRequest()?.abort();
  input.setOlderHistoryRequest(controller);
  input.setMoreBusy(true);
  input.setMoreError(undefined);
  void (async () => {
    let rows: OwnedOlderHistory = previous;
    try {
      for (let i = 0; i < remaining && rows.nextCursor && current(); i++) {
        const cursor = rows.nextCursor;
        const page = await input.readOlderPage(cursor, controller.signal, current);
        if (!current()) return;
        rows = { ...appendAppHistory(rows, cursor, page), ownerIsCurrent: stillAuthorized };
        input.setOlderRuns(rows);
        if (page.runs.some((run) => run.id === saved.runId)) return restoreFocus();
        if (cursor === page.nextCursor) break;
      }
    } catch (cause) {
      if (!current()) return;
      if (isAppReadRefusal(cause)) input.retireHistory();
      else input.setMoreError(friendlyError(cause, t).message);
    } finally {
      if (!frame) stop();
      if (input.getOlderHistoryRequest() === controller) {
        input.setOlderHistoryRequest(undefined);
        if (!input.isDisposed()) input.setMoreBusy(false);
      }
    }
  })();
  return cleanup;
}

export async function executeReadSnapshots(input: {
  readonly source: string;
  readonly ids: readonly string[];
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}): Promise<{ readonly source: string; readonly value: readonly SourceSnapshot[] }> {
  const value = await findSourceSnapshotsByIds(input.source, input.ids, {
    signal: input.signal,
    isCurrent: input.isCurrent,
  });
  return { source: input.source, value };
}

export async function executeSaveOrCheckAutoUpdate(input: {
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly target: CapsuleAppView;
  readonly app: () => CapsuleAppView | undefined;
  readonly ownsToggle: () => boolean;
  readonly isCurrent: () => boolean;
  readonly setAutoUpdateBusy: (busy: boolean) => void;
  readonly setAutoUpdateError: (message: string | undefined) => void;
  readonly autoUpdateReadPending: () => boolean | undefined;
  readonly setAutoUpdateReadPending: (pending: boolean | undefined) => void;
  readonly refetchApp: AppManagementReads["refetchApp"];
  readonly refetchContext: AppManagementReads["refetchContext"];
}): Promise<void> {
  const { target, ownsToggle, isCurrent } = input;
  try {
    if (!input.readOnly) await setCapsuleAutoUpdate(target.capsuleId, input.enabled, { isCurrent });
    if (!isCurrent()) return;
    input.setAutoUpdateReadPending(input.enabled);
    // Use the same resource as background refreshes so response order cannot
    // replace a more recent app view with an older confirmation snapshot.
    const observed = await input.refetchApp({ isCurrent, cache: "no-store", workspaceId: target.workspaceId });
    if (!isCurrent()) return;
    // Solid still resolves a superseded refetch. Only the adopted view can confirm the setting.
    if (!observed || observed !== input.app() || typeof observed.version.autoUpdate !== "boolean") {
      input.setAutoUpdateError(t("app.version.autoReadUnconfirmed"));
      return;
    }
    input.setAutoUpdateReadPending(undefined);
    if (observed.version.autoUpdate !== input.enabled) {
      throw new ControlApiError(502, "auto_update_unconfirmed", "Automatic update setting could not be confirmed.");
    }
    await Promise.allSettled([input.refetchContext({ isCurrent })]);
  } catch (cause) {
    if (isCurrent()) {
      input.setAutoUpdateError(input.autoUpdateReadPending() === undefined
        ? friendlyError(cause, t).message
        : t("app.version.autoReadUnconfirmed"));
    }
  } finally {
    if (ownsToggle()) input.setAutoUpdateBusy(false);
  }
}

export async function executeResumeConfigurationPlan(input: {
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly authorityGuard: string;
  readonly isCurrent: () => boolean;
  readonly approvalHeader?: string;
}): Promise<string> {
  const result = await resumeCapsuleConfigurationPlan(input.capsuleId, {
    installConfigId: input.installConfigId,
    authorityGuard: input.authorityGuard,
  }, { isCurrent: input.isCurrent,
    ...(input.approvalHeader ? { headers: { "X-Takosumi-Execution-Approval": input.approvalHeader } } : {}),
  });
  return result.configurationPlan.planRunId;
}
