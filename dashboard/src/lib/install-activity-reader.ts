import { batch, createEffect, createSignal, onCleanup, type Accessor } from "solid-js";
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
  const [activities, setActivities] = createSignal<readonly VerifiedInstallActivity[]>([]);
  const [completedCapsuleIds, setCompletedCapsuleIds] = createSignal<readonly string[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [revision, setRevision] = createSignal(0);
  let generation = 0;
  let liveSessionState: SessionState | undefined;
  const unsubscribeSession = onSessionStateChange((state) => {
    liveSessionState = state;
    setRevision((value) => value + 1);
  });
  onCleanup(unsubscribeSession);

  createEffect(() => {
    if (!enabled()) {
      setActivities([]);
      setCompletedCapsuleIds([]);
      setLoading(false);
      return;
    }
    const scope = owner();
    revision();
    const token = ++generation;
    const controller = new AbortController();
    const sessionIsCurrent = sessionCheck();
    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const resolved = new Map<string, VerifiedInstallActivity>();
    const done = new Set<string>();
    const records = readInstallActivityRecords(scope);
    const ids = records.map((record) => record.attemptId);
    const rememberedAt = new Map(records.map((record) => [record.attemptId, record.at]));
    setActivities([]);
    setCompletedCapsuleIds([]);
    setLoading(ids.length > 0);
    const current = () => token === generation && sessionIsCurrent() &&
      (liveSessionState === undefined || liveSessionState.kind === "authenticated" &&
        liveSessionState.session.subject === scope.principalId &&
        (liveSessionState.session.primaryAccountId ?? liveSessionState.session.subject) === scope.accountId) &&
      owner().principalId === scope.principalId && owner().accountId === scope.accountId &&
      owner().workspaceId === scope.workspaceId;

    const refresh = async () => {
      let personalNamespace: boolean;
      try {
        personalNamespace = await appOwnershipAvailable(controller.signal);
      } catch {
        if (current()) setLoading(false);
        return;
      }
      if (!current()) return;
      if (!personalNamespace && !scope.workspaceId) {
        for (const id of ids) done.add(id);
        setLoading(false);
        return;
      }
      const completed: string[] = [];
      const remove = (attemptId: string) => {
        resolved.delete(attemptId);
        done.add(attemptId);
        forgetInstallActivity(scope, attemptId);
      };
      await Promise.all(ids.map(async (attemptId) => {
        if (done.has(attemptId)) return;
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
            remove(attemptId);
            return;
          }
          if (result.invalidated || plan.phase === "failed" || plan.phase === "discarded") {
            remove(attemptId);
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
              remove(attemptId);
              return;
            }
            if (stage === "complete") {
              remove(attemptId);
              completed.push(plan.capsuleId);
              return;
            }
            if (stage === "preparing" || stage === "review" || stage === "installing" || stage === "failed") {
              verifiedStage = stage;
            } else {
              remove(attemptId);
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
              remove(attemptId);
              completed.push(app.capsuleId);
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
              remove(attemptId);
            }
            return;
          }
          if ((verifiedStage === "review" && !fresh) || verifiedStage === "failed") done.add(attemptId);
          resolved.set(attemptId, {
            attemptId,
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
            remove(attemptId);
          }
        }
      }));
      if (!current()) return;
      batch(() => {
        setActivities(ids.flatMap((id) => resolved.get(id) ?? []));
        if (completed.length) setCompletedCapsuleIds(completed);
        setLoading(false);
      });
    };

    // Never stack status reads. An idle page with no active jobs performs
    // no polling. Long jobs back off, pause when hidden, and refresh on return.
    const read = async () => {
      if (reading || !current() || done.size === ids.length || document.hidden) return;
      reading = true;
      try {
        await refresh();
      } finally {
        reading = false;
        if (current() && !document.hidden && done.size < ids.length && polls < MAX_REFRESHES) {
          const delay = Math.min(30_000, POLL_MS * (1 + Math.floor(polls / 4)));
          timer = setTimeout(() => { polls++; void read(); }, delay);
        }
      }
    };
    const resume = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      polls = 0;
      void read();
    };
    const unsubscribe = onInstallActivityChange(scope, () => {
      if (!current()) return;
      // A second tab can finish the job and remove its pointer before this
      // tab polls. Refresh inventory once for previously verified items.
      const kept = new Set(readInstallActivityRecords(scope).map((record) => record.attemptId));
      const removed = [...resolved.values()].flatMap((item) =>
        !kept.has(item.attemptId) && item.capsuleId ? [item.capsuleId] : []
      );
      if (removed.length) setCompletedCapsuleIds(removed);
      setRevision((value) => value + 1);
    });
    if (ids.length > 0) {
      document.addEventListener("visibilitychange", resume);
      window.addEventListener("online", resume);
      void read();
    }
    onCleanup(() => {
      generation++;
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      unsubscribe();
    });
  });

  return { activities, completedCapsuleIds, loading };
}
