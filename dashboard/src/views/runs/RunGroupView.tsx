/**
 * RunGroup view (`/run-groups/:id`) — a historical grouped update: multiple
 * Runs ordered across a Workspace update or drift check.
 * Shows the group status + ordered member list. Grouped approval is retired
 * (TASK-0118 P9.1-g: `POST /api/v1/run-groups/:id/approve` answers 410), so the
 * view only says so; each member is reviewed and approved from its own Run.
 */
import "../../styles/wave-a.css";
import "../../styles/wave-b.css";
import "./RunGroupView.css";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { useParams } from "@solidjs/router";
import { Layers } from "lucide-solid";
import Page from "../account/components/auth/Page.tsx";
import { currentSessionCheck } from "../account/lib/session.ts";
import {
  ControlApiError,
  type Run,
  type RunGroupWithRuns,
} from "../../lib/control-api-core.ts";
import { getRunGroup } from "../../lib/control-api-runs.ts";
import { listCapsulesCached } from "../../lib/capsule-list.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { isReviewRun, runCapsuleId } from "../../lib/run-approval.ts";
import { runGroupMemberHref } from "../../lib/run-group-links.ts";
import { runGroupFailures } from "../../lib/run-group-failures.ts";
import { operationLabel, runStatusLabel, runTone } from "../../lib/labels.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";
import { t } from "../../i18n/index.ts";
import PageHeader from "../../components/ui/PageHeader.tsx";
import Button from "../../components/ui/Button.tsx";
import { Card, CardHeader } from "../../components/ui/Card.tsx";
import { Badge, StatusBadge } from "../../components/ui/Badge.tsx";
import EmptyState from "../../components/ui/EmptyState.tsx";
import Skeleton from "../../components/ui/Skeleton.tsx";
import { fetchFailedMessage } from "../../lib/error-copy-core.ts";
import { appPageHref } from "../../lib/app-url.ts";

const RUN_GROUP_POLL_MS = 5_000;
const RUN_GROUP_POLL_MAX_MS = 30_000;
const MAX_RUN_GROUP_ERROR_POLLS = 5;

export default function RunGroupView() {
  return <Page title={t("runGroup.title")}>{() => <Inner />}</Page>;
}

function Inner() {
  const params = useParams();
  const groupId = createMemo(() => params.id ?? "");
  const readScope = createMemo(() => ({ id: groupId() }));
  let disposed = false;
  let activeController: AbortController | undefined;
  const abortActiveRequest = () => {
    activeController?.abort();
    activeController = undefined;
  };
  onCleanup(() => {
    disposed = true;
    abortActiveRequest();
  });

  // Track which route scope produced the current error so navigating from an
  // errored `/run-groups/A` to `/run-groups/B` shows the loading skeleton
  // instead of flashing A's error EmptyState while B loads.
  const [errorState, setErrorState] = createSignal<{
    readonly scope: ReturnType<typeof readScope>;
    readonly error: unknown;
    readonly hadAccess: boolean;
  }>();
  let lastAuthorized: ReturnType<typeof readScope> | undefined;
  const [consecutivePollErrors, setConsecutivePollErrors] = createSignal(0);
  let requestSeq = 0;
  const [group, { refetch }] = createResource<
    RunGroupWithRuns,
    ReturnType<typeof readScope>
  >(
    readScope,
    async (scope, { refetching }) => {
      abortActiveRequest();
      const controller = new AbortController();
      activeController = controller;
      const seq = ++requestSeq;
      const isCurrentSession = currentSessionCheck();
      const isCurrent = () =>
        !disposed && seq === requestSeq && readScope() === scope && isCurrentSession();
      if (!refetching) {
        setErrorState(undefined);
        setConsecutivePollErrors(0);
      }
      try {
        const value = await getRunGroup(scope.id, {
          signal: controller.signal,
          isCurrent,
          reuseRecentSharedAuthProbe: !refetching,
        });
        if (isCurrent()) {
          lastAuthorized = scope;
          setErrorState(undefined);
          setConsecutivePollErrors(0);
        }
        return value;
      } catch (cause) {
        if (isCurrent()) {
          setErrorState({ scope, error: cause, hadAccess: lastAuthorized === scope });
          if (refetching) setConsecutivePollErrors((count) => count + 1);
        }
        throw cause;
      } finally {
        if (activeController === controller) activeController = undefined;
      }
    },
  );
  const groupError = () => {
    const state = errorState();
    return state && state.scope === readScope() ? state.error : undefined;
  };
  // Last GOOD payload: an errored resource throws on read, and one transient
  // poll failure must neither blank the member list nor stop the poll — keep
  // rendering this snapshot and surface a quiet inline notice instead. The
  // EmptyState below is reserved for a failed INITIAL load.
  const [receivedSnapshot, setSnapshot] = createSignal<RunGroupWithRuns | undefined>();
  // The router can keep this component mounted while :id changes. Never show
  // the last group's rows, links, or refresh action under the next group URL
  // or after a definitive access refusal. Transient reads keep the snapshot.
  const readDenied = () => {
    const error = groupError();
    return error instanceof ControlApiError &&
      (error.status === 401 || error.status === 403);
  };
  // An initial access check may be repeated. Once the screen has shown
  // members, a later denial retires that view until a fresh navigation.
  const mayRetryAccess = () => readDenied() && errorState()?.hadAccess === false;
  const readRetired = () => {
    const error = groupError();
    return error instanceof ControlApiError &&
      (error.status === 401 || error.status === 403 || error.status === 404);
  };
  const snapshot = () => {
    const value = receivedSnapshot();
    return !readRetired() && value?.runGroup.id === groupId() ? value : undefined;
  };
  createEffect(() => {
    if (readRetired()) setSnapshot(undefined);
  });
  createEffect(() => {
    if (group.error || groupError()) return;
    const latest = group.latest;
    if (latest?.runGroup.id === groupId()) setSnapshot(latest);
  });
  // A grouped update executes over minutes — a single static read would never
  // show members progressing to デプロイ済み. Mirror RunView's fallback poll:
  // refetch every ~5s while any member run is non-terminal, pause on a hidden
  // tab (refetch on return), back off and cap consecutive poll failures, and
  // stop once every member has settled.
  const anyMemberActive = createMemo(() => {
    const current = snapshot();
    if (!current) return false;
    return current.runs.some((r) => !isTerminalRunStatus(r.status));
  });
  const [pageVisible, setPageVisible] = createSignal(
    typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const [online, setOnline] = createSignal(
    typeof navigator === "undefined" || navigator.onLine !== false,
  );
  if (typeof document !== "undefined") {
    const onVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      setPageVisible(visible);
      if (visible) {
        setConsecutivePollErrors(0);
        if (anyMemberActive() && !group.loading && (typeof navigator === "undefined" || navigator.onLine !== false)) {
          void refetch();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() =>
      document.removeEventListener("visibilitychange", onVisibility),
    );
  }
  if (typeof window !== "undefined") {
    const onOnline = () => {
      setOnline(true);
      setConsecutivePollErrors(0);
      if (pageVisible() && anyMemberActive() && !group.loading) void refetch();
    };
    const onOffline = () => {
      setOnline(false);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    onCleanup(() => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    });
  }
  createEffect(() => {
    // Re-arm after every settle so the poll chains (state flips
    // ready → refreshing → ready on each cycle and never throws) and skip
    // arming while a read is already in flight so >5s responses never overlap.
    void group.state;
    if (!pageVisible() || !anyMemberActive() || group.loading) return;
    if (!online() || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
    const failures = consecutivePollErrors();
    if (failures >= MAX_RUN_GROUP_ERROR_POLLS) return;
    const delay = Math.min(RUN_GROUP_POLL_MS * 2 ** failures, RUN_GROUP_POLL_MAX_MS);
    const timer = setTimeout(() => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      void refetch();
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });

  // Member service names (best-effort): the Run payload carries only the
  // Capsule id, so resolve names from the cached Workspace capsule list —
  // rows and their links must be distinguishable per service, not five
  // identical サービスを開く/変更内容を開く.
  const [capsules] = createResource(
    () => snapshot()?.runGroup.workspaceId ?? null,
    (id) => listCapsulesCached(id, { includeDestroyed: true }),
  );
  const capsuleNames = createMemo(() => {
    const map = new Map<string, string>();
    for (const capsule of capsules.error ? [] : (readyOrUndefined(capsules) ?? [])) {
      map.set(capsule.id, capsule.name);
    }
    return map;
  });
  const failedMembers = createMemo(() => {
    const current = snapshot();
    if (!current) return [];
    const runCapsuleIds = current.runs.flatMap((run) => {
      const capsuleId = runCapsuleId(run);
      return capsuleId ? [capsuleId] : [];
    });
    return runGroupFailures(current.runGroup.graphJson, runCapsuleIds);
  });

  // AT-visible progress: member statuses flip silently in the list — mirror
  // the count into one polite live line ("5 件中 3 件が完了").
  const doneCount = createMemo(
    () =>
      (snapshot()?.runs ?? []).filter((r) => isTerminalRunStatus(r.status))
        .length + failedMembers().length,
  );
  const totalCount = createMemo(
    () => (snapshot()?.runs.length ?? 0) + failedMembers().length,
  );

  // The manual 更新 / 再試行 buttons must go busy ONLY for a user-initiated
  // refresh — tying them to group.loading made them flicker (and evict focus)
  // on every 5s poll refetch.
  const [manualRefreshing, setManualRefreshing] = createSignal(false);
  let manualRefreshToken = 0;
  createEffect(() => {
    void readScope();
    manualRefreshToken += 1;
    setManualRefreshing(false);
  });
  const manualRefresh = async (): Promise<void> => {
    if (manualRefreshing()) return;
    if (readRetired() && !mayRetryAccess()) return;
    const token = ++manualRefreshToken;
    setConsecutivePollErrors(0);
    setManualRefreshing(true);
    try {
      await refetch();
    } catch {
      // Rendered via groupError() / the inline refresh notice.
    } finally {
      if (!disposed && manualRefreshToken === token) setManualRefreshing(false);
    }
  };

  return (
    <div
      class="wa-run-group-view"
      data-route-pending={group.loading && !snapshot() && !groupError() ? "" : undefined}
    >
      <PageHeader
        title={t("runGroup.title")}
        subtitle={t("runGroup.subtitle")}
        actions={
          <>
            <Show when={snapshot()}>
              <Button
                variant="secondary"
                type="button"
                busy={manualRefreshing()}
                onClick={() => void manualRefresh()}
              >
                {t("common.refresh")}
              </Button>
            </Show>
            <Button variant="ghost" href="/">
              {t("app.backHome")}
            </Button>
          </>
        }
      />

      {/* One polite line so member-status transitions are not silent to
          assistive tech (the visible badges swap with no announcement). Mount
          the region EMPTY above `<Switch>` before `snapshot()` lands so the
          first value announces as a change instead of pre-existing content. */}
      <p class="sr-only" role="status" aria-live="polite">
        <Show when={snapshot() && totalCount() > 0}>
          {t("runGroup.progressStatus", {
            done: doneCount(),
            total: totalCount(),
          })}
        </Show>
      </p>

      <Switch>
        <Match when={!snapshot() && group.loading && !groupError()}>
          <Card>
            <Skeleton variant="block" />
          </Card>
        </Match>
        {/* Initial load failed — nothing to render yet. A refetch error while
            a snapshot exists falls through to the content match below. */}
        <Match when={groupError() && !snapshot()}>
          <Show
            when={readRetired()}
            fallback={
              <EmptyState
                icon={<Layers size={28} />}
                title={t("runGroup.title")}
                message={fetchFailedMessage(groupError(), t)}
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    busy={manualRefreshing()}
                    onClick={() => void manualRefresh()}
                  >
                    {t("common.retry")}
                  </Button>
                }
              />
            }
          >
            <EmptyState
              icon={<Layers size={28} />}
              title={t(readDenied() ? "run.accessDeniedTitle" : "run.notFoundTitle")}
              message={t(readDenied() ? "run.accessDeniedMessage" : "run.notFoundMessage")}
              action={
                <div class="wa-title-row">
                  <Show when={mayRetryAccess()}>
                    <Button
                      variant="secondary"
                      type="button"
                      busy={manualRefreshing()}
                      onClick={() => void manualRefresh()}
                    >
                      {t("common.retry")}
                    </Button>
                  </Show>
                  <Button
                    variant={mayRetryAccess() ? "ghost" : "secondary"}
                    href="/"
                    rel={readDenied() ? "external" : undefined}
                  >
                    {t("app.backHome")}
                  </Button>
                </div>
              }
            />
          </Show>
        </Match>
        <Match when={snapshot()}>
          {(g) => {
            return (
              <div class="wa-stack">
                <Show when={groupError()}>
                  <p class="wa-notice" role="alert">
                    {t("runGroup.refreshFailed")}
                  </p>
                </Show>
                <Card>
                  <CardHeader
                    title={
                      <span class="wa-title-row">
                        {t("runGroup.title")}
                        <Show when={g().runGroup.status}>
                          <StatusBadge
                            status={g().runGroup.status}
                            label={runStatusLabel}
                            tone={runTone}
                          />
                        </Show>
                      </span>
                    }
                  />
                  {/* Grouped approval is retired: no button that can only
                      fail. Each member is approved from its own change. */}
                  <p class="wa-notice">{t("runGroup.approvalRetired")}</p>
                  <details class="wb-disclosure">
                    <summary>{t("run.details.title")}</summary>
                    <div class="wb-stack-sm">
                      <div>
                        <span class="muted">{t("runGroup.groupId")}</span>
                        <div>
                          <code>{g().runGroup.id}</code>
                        </div>
                      </div>
                      <Show when={g().runGroup.type}>
                        {(type) => (
                          <div>
                            <span class="muted">{t("run.details.type")}</span>
                            <div>
                              <code>{type()}</code>
                            </div>
                          </div>
                        )}
                      </Show>
                    </div>
                  </details>
                </Card>

                <Card>
                  <CardHeader
                    title={
                      <span class="wa-title-row">
                        {t("runGroup.members")}
                        <Badge tone="muted">{totalCount()}</Badge>
                      </span>
                    }
                  />
                  <Show
                    when={totalCount() > 0}
                    fallback={<p class="muted">{t("runGroup.membersEmpty")}</p>}
                  >
                    <ul class="wa-run-group-list">
                      <For each={g().runs}>
                        {(run) => (
                          <RunGroupMemberRow
                            run={run}
                            groupId={g().runGroup.id}
                            serviceName={capsuleNames().get(
                              runCapsuleId(run) ?? "",
                            )}
                          />
                        )}
                      </For>
                      <For each={failedMembers()}>
                        {(failure) => (
                          <RunGroupFailureRow
                            capsuleId={failure.capsuleId}
                            serviceName={capsuleNames().get(failure.capsuleId)}
                          />
                        )}
                      </For>
                    </ul>
                  </Show>
                </Card>
              </div>
            );
          }}
        </Match>
      </Switch>
    </div>
  );
}

function RunGroupMemberRow(props: {
  readonly run: Run;
  readonly groupId: string;
  readonly serviceName?: string | undefined;
}) {
  const run = () => props.run;
  const name = () => props.serviceName;
  const review = () => isReviewRun(run());
  return (
    <li class="wa-run-group-row">
      <div class="wa-run-group-main">
        <Show
          when={runCapsuleId(run())}
          fallback={<span class="muted">{t("common.unknown")}</span>}
        >
          {(id) => (
            /* The resolved service NAME is the visible link text — five rows
               of identical サービスを開く are indistinguishable both visually
               and to a screen reader; the aria-label keeps the action verb. */
            <a
              class="wa-run-group-service"
              href={appPageHref(id())}
              aria-label={
                name()
                  ? t("runGroup.openServiceAria", { name: name()! })
                  : undefined
              }
            >
              {name() ?? t("runGroup.openService")}
            </a>
          )}
        </Show>
        <span class="wa-run-group-change">{operationLabel(run().type)}</span>
      </div>
      <StatusBadge
        status={run().status}
        label={runStatusLabel}
        tone={runTone}
      />
      <a
        class="wa-run-group-review"
        href={runGroupMemberHref(run().id, props.groupId)}
        aria-label={
          name() ? t(review() ? "runGroup.openRunAria" : "runGroup.openStatusAria", { name: name()! }) : undefined
        }
      >
        {t(review() ? "runGroup.openRun" : "runGroup.openStatus")}
      </a>
    </li>
  );
}

function RunGroupFailureRow(props: {
  readonly capsuleId: string;
  readonly serviceName?: string | undefined;
}) {
  const name = () => props.serviceName;
  return (
    <li class="wa-run-group-row">
      <div class="wa-run-group-main">
        <a
          class="wa-run-group-service"
          href={appPageHref(props.capsuleId)}
          aria-label={
            name()
              ? t("runGroup.openServiceAria", { name: name()! })
              : undefined
          }
        >
          {name() ?? t("runGroup.openService")}
        </a>
        <span class="wa-run-group-change">
          {t("controlError.dependencyRetired")}
        </span>
      </div>
      <StatusBadge status="failed" label={runStatusLabel} tone={runTone} />
    </li>
  );
}
