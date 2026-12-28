import { batch, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import type { InstallActivityStage, VerifiedInstallActivity } from "./install-activity-feed.ts";
import { appOwnershipAvailable, ControlApiError } from "./control-api-core.ts";
import { getCapsuleApp } from "./control-api-app-view.ts";
import { getGitInstallPlan } from "./control-api-install.ts";
import { getRunWithOptions } from "./control-api-runs.ts";
import { onSessionStateChange, type SessionState } from "../views/account/lib/session.ts";
import { useTabBrowse } from "./tab-browse.ts";
import {
  forgetInstallActivity,
  installRepository,
  readInstallRepository,
  rememberInstallRepository,
  INSTALL_ACTIVITY_TTL_MS,
  onInstallActivityChange,
  readInstallActivityRecords,
  type InstallActivityOwner,
} from "./install-activity.ts";

const POLL_MS = 8_000;
const FAST_REFRESHES = 30;
const SLOW_POLL_MS = 60_000;
const ACCEPTANCE_CHECK_MS = 60_000;

function repositoryLabel(value: string): string {
  let path = value.trim();
  try {
    path = new URL(path).pathname;
  } catch {
    const colon = path.indexOf(":");
    if (colon >= 0) path = path.slice(colon + 1);
  }
  const part = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
  const safe = part.replace(/\.git$/iu, "").replace(/[^\p{L}\p{N}._ -]/gu, "").trim();
  return safe.slice(0, 80) || "App";
}

function humanActivityLabel(capsuleName: string | undefined, repositoryUrl: string): string {
  const candidate = capsuleName?.trim() ?? "";
  const looksLikeGeneratedId = /^(?:app[-_])?[a-f0-9]{8}-[a-f0-9-]{20,}$/iu.test(candidate);
  return candidate && !looksLikeGeneratedId ? candidate : repositoryLabel(repositoryUrl);
}

// Unknown IDs hold every new install. A slow or failed status read for a
// previously verified ID can only conflict with that same repository.
function repositoryGate(initial: readonly (string | undefined)[] = []) {
  const [entries, setEntries] = createSignal(initial, {
    // A repeated 503 must not replace a button that has keyboard focus.
    equals: (a, b) => a.length === b.length && a.every((url, i) => url === b[i]),
  });
  const includes = (url?: string) => {
    const repositories = entries();
    if (!repositories.length) return false;
    const target = installRepository(url);
    return !target || repositories.some(repo => !repo || repo === target);
  };
  return [includes, setEntries] as const;
}

/**
 * Read only remembered explicit attempts. Local storage supplies candidate ids,
 * never status or authority; each id is re-authorized and identity checked.
 */
export function followInstallActivity(
  owner: Accessor<InstallActivityOwner>,
  sessionCheck: () => () => boolean,
  enabled: Accessor<boolean> = () => true,
) {
  let retryCurrent: (repository?: string) => void = () => undefined;
  const [activities, setActivities] = createSignal<readonly VerifiedInstallActivity[]>([], {
    // Repeated reads must not replace a Store button while it has focus.
    equals: (a, b) => a.length === b.length && a.every((item, index) => {
      const next = b[index]!;
      return item.attemptId === next.attemptId && item.workspaceId === next.workspaceId &&
        item.capsuleId === next.capsuleId &&
        item.label === next.label && item.stage === next.stage && item.modulePath === next.modulePath &&
        item.awaitingInputs === next.awaitingInputs &&
        item.source.url === next.source.url && item.source.path === next.source.path && item.source.ref === next.source.ref;
    }),
  });
  const [loading, setLoading] = repositoryGate([undefined]);
  const [unavailable, setMissing] = repositoryGate();
  const [sessionRevision, setSessionRevision] = createSignal(0);
  const [storageRevision, setStorageRevision] = createSignal(0);
  let liveSessionState: SessionState | undefined;
  const unsubscribeSession = onSessionStateChange((state) => {
    liveSessionState = state;
    setSessionRevision((value) => value + 1);
  });
  onCleanup(unsubscribeSession);

  // Keep the polling cadence independent of the read model. Another
  // pointer or a same-session refresh must not restart exhausted clocks.
  const schedules = new Map<string, { at: number; polls: number; running: boolean }>();
  let sameOwner: (() => boolean) | undefined;

  // Only changes to the pointer list can reuse verified rows. A different
  // session, workspace or owner always starts with an empty read model.
  const tracking = createMemo(() => {
    sessionRevision();
    if (!enabled()) {
      schedules.clear();
      return;
    }
    if (!sameOwner?.()) schedules.clear();
    const scope = owner();
    const sessionIsCurrent = sessionCheck();
    const ownsScope = () => sessionIsCurrent() &&
      (liveSessionState === undefined || liveSessionState.kind === "authenticated" &&
        liveSessionState.session.subject === scope.principalId &&
        (liveSessionState.session.primaryAccountId ?? liveSessionState.session.subject) === scope.accountId) &&
      owner().principalId === scope.principalId && owner().accountId === scope.accountId &&
      owner().workspaceId === scope.workspaceId;
    sameOwner = ownsScope;
    const [inventoryChange, notifyInventory] = createSignal<{
      readonly capsuleIds: readonly string[];
      readonly unresolved?: boolean;
      readonly verifiedCompleted?: boolean;
      readonly completion?: VerifiedInstallActivity;
    }>();
    return {
      scope, ownsScope, sessionIsCurrent, repositories: useTabBrowse(undefined)?.memory.installRepositories,
      resolved: new Map<string, VerifiedInstallActivity>(),
      inventoryChange, notifyInventory,
    };
  });

  createEffect(() => {
    const active = tracking();
    if (!active) {
      setActivities([]);
      setLoading([]);
      setMissing([]);
      return;
    }
    const { scope, resolved, repositories } = active;
    storageRevision();
    const controller = new AbortController();
    const done = new Set<string>();
    const records = readInstallActivityRecords(scope);
    const ids = records.map((record) => record.attemptId);
    const rememberedAt = new Map(records.map((record) => [record.attemptId, record.at]));
    const unresolved = new Map<string, string | undefined>();
    setMissing([]);
    for (const [id, schedule] of schedules) {
      if (schedule.at !== rememberedAt.get(id)) {
        schedules.delete(id);
        // Another tab can renew the same pointer while finishing a different
        // install. Reset its cadence without unmounting a still-valid tile.
        if (!rememberedAt.has(id) || Date.now() - schedule.at >= INSTALL_ACTIVITY_TTL_MS) resolved.delete(id);
      }
    }
    const publish = () => setActivities(ids.flatMap((id) => resolved.get(id) ?? []));
    publish();
    const initial = new Map<string, string | undefined>(ids.map(id => [id, undefined]));
    const publishLoading = () => setLoading([...initial.values()]);
    publishLoading();
    const current = () => !controller.signal.aborted && active.ownsScope();
    const attemptCurrent = (attemptId: string) => current() &&
      Date.now() - (rememberedAt.get(attemptId) ?? 0) < INSTALL_ACTIVITY_TTL_MS;

    // Discover the account collection once for this session and selection.
    // Refreshing Home after another install clears its list cache. That
    // inventory read must not stall this attempt's own authorized status GET.
    let personalNamespace: boolean | undefined;
    const refresh = async (attemptId: string, at: number) => {
      const isAttemptCurrent = () => attemptCurrent(attemptId);
      if (!isAttemptCurrent()) return;
      try {
        personalNamespace ??= await appOwnershipAvailable(controller.signal);
      } catch {
        return;
      }
      if (!isAttemptCurrent()) return;
      if (!personalNamespace && !scope.workspaceId) {
        done.add(attemptId);
        resolved.delete(attemptId);
        publish();
        return;
      }
      if (initial.has(attemptId)) {
        // Only after the current namespace check. The status GET still runs
        // even when another repository can be installed without waiting.
        initial.set(attemptId, readInstallRepository(repositories, scope, { attemptId, at }));
        publishLoading();
      }
      const remove = () => {
        repositories?.delete(attemptId);
        resolved.delete(attemptId);
        done.add(attemptId);
        forgetInstallActivity(scope, attemptId);
      };
      let completed: VerifiedInstallActivity | undefined;
      try {
        const result = await getGitInstallPlan(attemptId, {
          signal: controller.signal, isCurrent: isAttemptCurrent, omitReviewSummary: true,
        });
        if (!isAttemptCurrent()) return;
        // An actual response supersedes the remembered identity. Repopulate
        // only after the owner, attempt and returned stage have been checked.
        repositories?.delete(attemptId);
        const plan = result.installPlan;
        if (
          plan.id !== attemptId || plan.mode !== "attempt" ||
          plan.createdBy !== scope.principalId || (!personalNamespace && plan.workspaceId !== scope.workspaceId)
        ) {
          remove();
          return;
        }
        if (result.invalidated || plan.phase === "failed" || plan.phase === "discarded") {
          remove();
          return;
        }
        // A read from Home can overtake the pending PATCH or a reviewed
        // Apply. Do not freeze that older answer as the final decision.
        const fresh = Date.now() - (rememberedAt.get(attemptId) ?? 0) < ACCEPTANCE_CHECK_MS;
        const activity = (stage: InstallActivityStage): VerifiedInstallActivity => ({
          attemptId, workspaceId: plan.workspaceId,
          ...(plan.capsuleId ? { capsuleId: plan.capsuleId } : {}),
          source: { url: plan.source.url, path: plan.source.path, ref: plan.source.ref },
          ...(plan.installModulePath ?? plan.options.modulePath
            ? { modulePath: plan.installModulePath ?? plan.options.modulePath }
            : {}),
          label: humanActivityLabel(plan.capsule.name, plan.source.url),
          stage,
          ...(stage === "setup" && plan.operation === "install" && !plan.capsuleId && !plan.planRunId &&
            !plan.source.authConnectionId && !result.backgroundPreparation && !result.backgroundInstall &&
            plan.phase === "awaiting_input" && result.userAction.kind === "provide_inputs"
            ? { awaitingInputs: true as const } : {}),
          href: `/new?installPlan=${encodeURIComponent(attemptId)}`,
        });
        const stage = result.backgroundInstall?.stage;
        let verifiedStage: InstallActivityStage | undefined;
        if (result.backgroundInstall) {
          const action = result.userAction;
          if (!plan.capsuleId || !plan.planRunId || plan.phase !== "reviewable" ||
            action.kind !== "review_run" || action.capsuleId !== plan.capsuleId || action.planRunId !== plan.planRunId ||
            ((stage === "complete" || stage === "installing") && !result.backgroundInstall.applyRunId) ||
            ((stage === "preparing" || stage === "review") && result.backgroundInstall.applyRunId !== undefined)) {
            remove();
            return;
          }
          if (stage === "complete") {
            remove();
            completed = activity("refreshing");
            return;
          }
          if (stage === "failed") {
            if (plan.capsuleId) {
              try {
                const app = await getCapsuleApp(plan.capsuleId, {
                  workspaceId: plan.workspaceId, signal: controller.signal, isCurrent: isAttemptCurrent,
                });
                if (!isAttemptCurrent()) return;
                if (app.capsuleId === plan.capsuleId && app.workspaceId === plan.workspaceId) {
                  if (app.applied && app.state === "installed") {
                    remove();
                    completed = activity("refreshing");
                    return;
                  }
                  if (app.state === "installing") {
                    verifiedStage = "installing";
                  }
                }
              } catch {
                if (!isAttemptCurrent()) return;
              }
            }
            if (!verifiedStage) {
              remove();
              return;
            }
          } else if (stage === "preparing" || stage === "review" || stage === "installing") {
            verifiedStage = stage;
          } else {
            remove();
            return;
          }
        } else if (!result.backgroundInstall && result.nextAction === "review_run" && plan.capsuleId) {
          // Older servers omit backgroundInstall. A plan alone does not prove
          // that a Run was accepted, so inspect only this exact Capsule.
          if (plan.phase !== "reviewable" || !plan.planRunId || result.userAction.kind !== "review_run" ||
            result.userAction.capsuleId !== plan.capsuleId || result.userAction.planRunId !== plan.planRunId) return;
          const app = await getCapsuleApp(plan.capsuleId, {
            workspaceId: plan.workspaceId, signal: controller.signal, isCurrent: isAttemptCurrent,
          });
          if (!isAttemptCurrent() || app.capsuleId !== plan.capsuleId || app.workspaceId !== plan.workspaceId) return;
          if (app.applied && app.state === "installed") {
            remove();
            completed = activity("refreshing");
            return;
          }
          const latest = app.progress.run ?? app.latestRun;
          if (latest?.id && latest.id !== plan.planRunId) {
            const run = await getRunWithOptions(latest.id, { signal: controller.signal, isCurrent: isAttemptCurrent });
            if (!isAttemptCurrent() || run.id !== latest.id || run.capsuleId !== plan.capsuleId ||
              run.workspaceId !== plan.workspaceId) return;
            // A different, confirmed review is a successful read, not an
            // outage. It cannot stand in for this attempt. Keep the original
            // receipt intact and let the existing app offer Install another.
            if (run.type === "plan" && run.status === "succeeded" &&
              app.progress.review?.runId === run.id && app.progress.review.runType === "plan") {
              resolved.delete(attemptId);
              return "separate-review";
            }
            if (run.type !== "apply" || run.planRunId !== plan.planRunId) return;
            if (app.state === "installing") verifiedStage = "installing";
          }
        } else if (result.backgroundPreparation && plan.operation === "install" &&
          plan.runnerComputeProvider === "operator" && result.totalInstallMaximumMicros === 200_000 &&
          !plan.planRunId) {
          // The owner may already be at its internal, zero-input handoff.
          // While it still holds the job, do not offer a second action.
          verifiedStage = result.backgroundPreparation === "paused" ? "setup"
            : result.backgroundPreparation === "active" ? "preparing" : "checking";
          if (result.backgroundPreparation === "paused") done.add(attemptId);
        } else if (plan.operation === "install" && !plan.planRunId &&
          plan.runnerComputeProvider === "operator" && result.totalInstallMaximumMicros === 200_000 &&
          (plan.phase === "syncing_source" || plan.phase === "compiling_install" ||
            plan.phase === "analyzing_compatibility")) {
          // A declined or paused background handoff is still the same paid
          // attempt, including when the person returns on another day.
          verifiedStage = "setup";
        } else if (plan.phase === "awaiting_input" &&
          (result.userAction.kind === "choose_module" || result.userAction.kind === "provide_inputs")) {
          // A paused setup has no submitted Plan to review. New clicks can
          // still be advancing in their original tab, so keep polling briefly.
          const needsApproval = !plan.planRunId &&
            (plan.runnerComputeProvider === "operator" || plan.customerApprovalRequired);
          verifiedStage = fresh && !needsApproval ? "checking" : "setup";
        } else if (plan.phase === "creating_capsule" || plan.phase === "planning") {
          if (fresh) verifiedStage = "checking";
          else {
            remove();
            return;
          }
        }
        if (!verifiedStage) {
          if (result.nextAction === "none" || result.invalidated ||
            Date.now() - (rememberedAt.get(attemptId) ?? 0) >= ACCEPTANCE_CHECK_MS) {
            remove();
          }
          return;
        }
        if (((verifiedStage === "review" || verifiedStage === "setup") && !fresh) ||
          verifiedStage === "failed") done.add(attemptId);
        rememberInstallRepository(repositories, scope, { attemptId, at }, plan, active.sessionIsCurrent);
        resolved.set(attemptId, activity(verifiedStage));
      } catch (failure) {
        // A transient failure is not evidence that the attempt ended.
        if (!isAttemptCurrent()) return;
        if (failure instanceof ControlApiError
          ? failure.status === 0 || failure.status >= 500
          : failure instanceof TypeError) return "unavailable";
        repositories?.delete(attemptId);
        if (failure instanceof ControlApiError &&
          (failure.status === 403 || failure.status === 404 && Date.now() - at >= ACCEPTANCE_CHECK_MS)) remove();
      } finally {
        if (current()) batch(() => {
          publish();
          if (completed?.capsuleId) {
            active.notifyInventory({ capsuleIds: [completed.capsuleId], verifiedCompleted: true, completion: completed });
          }
        });
      }
    };

    // At most four separate clocks. A stalled request must not prevent a
    // different install from updating, or start a second read of the same id.
    const watchers = records.map(({ attemptId: id, at }) => {
      const schedule = schedules.get(id) ?? { at, polls: 0, running: false };
      schedules.set(id, schedule);
      const expiresAt = at + INSTALL_ACTIVITY_TTL_MS;
      const settleInitial = () => {
        if (initial.delete(id)) publishLoading();
      };
      const expire = () => {
        repositories?.delete(id);
        resolved.delete(id);
        done.add(id);
        publish();
      };
      let outcome: Awaited<ReturnType<typeof refresh>>;
      const finishRead = () => {
        // This includes a failed namespace read before the attempt GET.
        // A verified empty result and a temporary outage must stay distinct.
        if (outcome !== "separate-review" && !done.has(id) && !resolved.has(id)) {
          unresolved.set(id, outcome === "unavailable"
            ? readInstallRepository(repositories, scope, { attemptId: id, at }) : undefined);
        } else unresolved.delete(id);
        setMissing([...unresolved.values()]);
        settleInitial();
      };
      let reading = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        if (reading || !current() || done.has(id) || document.hidden) return;
        if (Date.now() >= expiresAt) {
          batch(() => { expire(); finishRead(); });
          return;
        }
        reading = true;
        try {
          // A later read may still confirm the original operation. Keep its
          // normal bounded observation, even after seeing a separate review.
          outcome = await refresh(id, at);
        } finally {
          reading = false;
          if (current()) batch(() => {
            const stage = resolved.get(id)?.stage;
            if (stage || done.has(id) || outcome === "separate-review") schedule.running = stage === "preparing" || stage === "installing";
            const remaining = expiresAt - Date.now();
            if (remaining <= 0) expire();
            else if (!document.hidden && !done.has(id) && (schedule.polls < FAST_REFRESHES || schedule.running)) {
              const delay = schedule.polls < FAST_REFRESHES
                ? Math.min(30_000, POLL_MS * (1 + Math.floor(schedule.polls / 4)))
                : SLOW_POLL_MS;
              timer = setTimeout(() => { schedule.polls++; void read(); }, Math.min(delay, remaining));
            }
            finishRead();
          });
        }
      };
      const stop = () => clearTimeout(timer);
      const resume = () => {
        stop();
        // Refresh a confirmed install immediately on return, without
        // restarting fast polling or waking unverified attempts indefinitely.
        if (schedule.polls < FAST_REFRESHES || schedule.running || Date.now() >= expiresAt) void read();
        else finishRead();
      };
      const retry = (target?: string) => {
        if (!unresolved.has(id) || done.has(id) || reading || document.hidden || !current()) return;
        // Home asks about all submissions. A detail page asks about one
        // repository plus any IDs whose identity is still unknown.
        const repository = unresolved.get(id);
        if (target && repository && target !== repository) return;
        stop();
        // An explicit retry must not restart an exhausted polling budget.
        initial.set(id, repository);
        publishLoading();
        void read();
      };
      return { resume, stop, retry };
    });
    const resume = () => watchers.forEach((watcher) => watcher.resume());
    const retry = (target?: string) => watchers.forEach((watcher) => watcher.retry(target));
    retryCurrent = retry;
    const unsubscribe = onInstallActivityChange(scope, () => {
      if (!current()) return;
      // Another tab may finish even before our first GET returns. A removed
      // pointer only requests an inventory read, never proves installation.
      const kept = new Set(readInstallActivityRecords(scope).map((record) => record.attemptId));
      const removed = ids.filter((id) => !kept.has(id) && (!done.has(id) || resolved.has(id)));
      if (removed.length) {
        const capsuleIds = removed.flatMap((id) => resolved.get(id)?.capsuleId ?? []);
        active.notifyInventory({ capsuleIds, unresolved: capsuleIds.length !== removed.length, verifiedCompleted: false });
      }
      setStorageRevision((value) => value + 1);
    });
    if (ids.length > 0) {
      document.addEventListener("visibilitychange", resume);
      window.addEventListener("online", resume);
      resume();
    }
    onCleanup(() => {
      controller.abort();
      watchers.forEach((watcher) => watcher.stop());
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      unsubscribe();
      if (retryCurrent === retry) retryCurrent = () => undefined;
    });
  });

  return {
    activities,
    inventoryChange: () => tracking()?.inventoryChange(),
    loading,
    unavailable,
    retry: (url?: string) => { if (tracking()) retryCurrent(installRepository(url)); },
  };
}
