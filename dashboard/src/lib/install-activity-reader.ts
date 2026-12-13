import { batch, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import type { InstallActivityStage, VerifiedInstallActivity } from "./install-activity-feed.ts";
import { appOwnershipAvailable, ControlApiError, getCapsuleApp, getGitInstallPlan, getRunWithOptions } from "./control-api.ts";
import { onSessionStateChange, type SessionState } from "../views/account/lib/session.ts";
import {
  forgetInstallActivity,
  onInstallActivityChange,
  readInstallActivityRecords,
  type InstallActivityOwner,
} from "./install-activity.ts";

const POLL_MS = 8_000;
const MAX_REFRESHES = 30;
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

/**
 * Read only remembered explicit attempts. Local storage supplies candidate ids,
 * never status or authority; each id is re-authorized and identity checked.
 */
export function followInstallActivity(
  owner: Accessor<InstallActivityOwner>,
  sessionCheck: () => () => boolean,
  enabled: Accessor<boolean> = () => true,
) {
  const [activities, setActivities] = createSignal<readonly VerifiedInstallActivity[]>([], {
    // Repeated reads must not replace a Store button while it has focus.
    equals: (a, b) => a.length === b.length && a.every((item, index) => {
      const next = b[index]!;
      return item.attemptId === next.attemptId && item.workspaceId === next.workspaceId &&
        item.capsuleId === next.capsuleId &&
        item.label === next.label && item.stage === next.stage && item.modulePath === next.modulePath &&
        item.source.url === next.source.url && item.source.path === next.source.path && item.source.ref === next.source.ref;
    }),
  });
  const [loading, setLoading] = createSignal(true);
  const [sessionRevision, setSessionRevision] = createSignal(0);
  const [storageRevision, setStorageRevision] = createSignal(0);
  let liveSessionState: SessionState | undefined;
  const unsubscribeSession = onSessionStateChange((state) => {
    liveSessionState = state;
    setSessionRevision((value) => value + 1);
  });
  onCleanup(unsubscribeSession);

  // Only changes to the pointer list can reuse verified rows. A different
  // session, workspace or owner always starts with an empty read model.
  const tracking = createMemo(() => {
    sessionRevision();
    if (!enabled()) return;
    const [inventoryChange, notifyInventory] = createSignal<{
      readonly capsuleIds: readonly string[];
      readonly unresolved?: boolean;
    }>();
    return {
      scope: owner(), sessionIsCurrent: sessionCheck(), resolved: new Map<string, VerifiedInstallActivity>(),
      inventoryChange, notifyInventory,
    };
  });

  createEffect(() => {
    const active = tracking();
    if (!active) {
      setActivities([]);
      setLoading(false);
      return;
    }
    const { scope, sessionIsCurrent, resolved } = active;
    storageRevision();
    const controller = new AbortController();
    const done = new Set<string>();
    const records = readInstallActivityRecords(scope);
    const ids = records.map((record) => record.attemptId);
    const rememberedAt = new Map(records.map((record) => [record.attemptId, record.at]));
    for (const id of resolved.keys()) if (!rememberedAt.has(id)) resolved.delete(id);
    const publish = () => setActivities(ids.flatMap((id) => resolved.get(id) ?? []));
    publish();
    const initial = new Set(ids);
    setLoading(initial.size > 0);
    const current = () => !controller.signal.aborted && sessionIsCurrent() &&
      (liveSessionState === undefined || liveSessionState.kind === "authenticated" &&
        liveSessionState.session.subject === scope.principalId &&
        (liveSessionState.session.primaryAccountId ?? liveSessionState.session.subject) === scope.accountId) &&
      owner().principalId === scope.principalId && owner().accountId === scope.accountId &&
      owner().workspaceId === scope.workspaceId;

    // Discover the account collection once for this session and selection.
    // Refreshing Home after another install clears its list cache. That
    // inventory read must not stall this attempt's own authorized status GET.
    let personalNamespace: boolean | undefined;
    const refresh = async (attemptId: string) => {
      try {
        personalNamespace ??= await appOwnershipAvailable(controller.signal);
      } catch {
        return;
      }
      if (!current()) return;
      if (!personalNamespace && !scope.workspaceId) {
        done.add(attemptId);
        resolved.delete(attemptId);
        publish();
        return;
      }
      const remove = () => {
        resolved.delete(attemptId);
        done.add(attemptId);
        forgetInstallActivity(scope, attemptId);
      };
      let completed: string | undefined;
      try {
        const result = await getGitInstallPlan(attemptId, {
          signal: controller.signal, isCurrent: current, omitReviewSummary: true,
        });
        if (!current()) return;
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
            completed = plan.capsuleId;
            return;
          }
          if (stage === "preparing" || stage === "review" || stage === "installing" || stage === "failed") {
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
            workspaceId: plan.workspaceId, signal: controller.signal, isCurrent: current,
          });
          if (!current() || app.capsuleId !== plan.capsuleId || app.workspaceId !== plan.workspaceId) return;
          if (app.applied && app.state === "installed") {
            remove();
            completed = app.capsuleId;
            return;
          }
          const latest = app.progress.run ?? app.latestRun;
          if (latest?.id && latest.id !== plan.planRunId) {
            const apply = await getRunWithOptions(latest.id, { signal: controller.signal, isCurrent: current });
            if (!current() || apply.id !== latest.id || apply.capsuleId !== plan.capsuleId ||
              apply.workspaceId !== plan.workspaceId || apply.type !== "apply" ||
              apply.planRunId !== plan.planRunId) return;
            if (app.state === "installing") verifiedStage = "installing";
          }
        } else if (plan.phase === "awaiting_input" &&
          (result.userAction.kind === "choose_module" || result.userAction.kind === "provide_inputs")) {
          verifiedStage = fresh ? "checking" : "review";
        } else if (plan.phase === "creating_capsule" || plan.phase === "planning") {
          verifiedStage = fresh ? "checking" : "failed";
        }
        if (!verifiedStage) {
          if (result.nextAction === "none" || result.invalidated ||
            Date.now() - (rememberedAt.get(attemptId) ?? 0) >= ACCEPTANCE_CHECK_MS) {
            remove();
          }
          return;
        }
        if ((verifiedStage === "review" && !fresh) || verifiedStage === "failed") done.add(attemptId);
        resolved.set(attemptId, {
          attemptId, workspaceId: plan.workspaceId,
          ...(plan.capsuleId ? { capsuleId: plan.capsuleId } : {}),
          source: { url: plan.source.url, path: plan.source.path, ref: plan.source.ref },
          ...(plan.installModulePath ?? plan.options.modulePath
            ? { modulePath: plan.installModulePath ?? plan.options.modulePath }
            : {}),
          label: humanActivityLabel(plan.capsule.name, plan.source.url),
          stage: verifiedStage,
          href: `/new?installPlan=${encodeURIComponent(attemptId)}`,
        });
      } catch (failure) {
        // A transient failure is not evidence that the attempt ended.
        if (current() && failure instanceof ControlApiError &&
          (failure.status === 403 || failure.status === 404 &&
            Date.now() - (rememberedAt.get(attemptId) ?? 0) >= ACCEPTANCE_CHECK_MS)) {
          remove();
        }
      } finally {
        if (current()) batch(() => {
          publish();
          if (completed) active.notifyInventory({ capsuleIds: [completed] });
        });
      }
    };

    // At most four separate clocks. A stalled request must not prevent a
    // different install from updating, or start a second read of the same id.
    const watchers = ids.map((id) => {
      let polls = 0;
      let reading = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        if (reading || !current() || done.has(id) || document.hidden) return;
        reading = true;
        try {
          await refresh(id);
        } finally {
          reading = false;
          if (current()) {
            if (initial.delete(id) && !initial.size) setLoading(false);
            if (!document.hidden && !done.has(id) && polls < MAX_REFRESHES) {
              const delay = Math.min(30_000, POLL_MS * (1 + Math.floor(polls / 4)));
              timer = setTimeout(() => { polls++; void read(); }, delay);
            }
          }
        }
      };
      const stop = () => clearTimeout(timer);
      const resume = () => {
        stop();
        polls = 0;
        void read();
      };
      return { resume, stop };
    });
    const resume = () => watchers.forEach((watcher) => watcher.resume());
    const unsubscribe = onInstallActivityChange(scope, () => {
      if (!current()) return;
      // Another tab may finish even before our first GET returns. A removed
      // pointer only requests an inventory read, never proves installation.
      const kept = new Set(readInstallActivityRecords(scope).map((record) => record.attemptId));
      const removed = ids.filter((id) => !kept.has(id) && (!done.has(id) || resolved.has(id)));
      if (removed.length) {
        const capsuleIds = removed.flatMap((id) => resolved.get(id)?.capsuleId ?? []);
        active.notifyInventory({ capsuleIds, unresolved: capsuleIds.length !== removed.length });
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
    });
  });

  return { activities, inventoryChange: () => tracking()?.inventoryChange(), loading };
}
