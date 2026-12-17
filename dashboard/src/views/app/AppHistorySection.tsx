/**
 * History: this app's events — install, updates, settings changes, version
 * changes, failed attempts, plans a policy stopped or that wait for an
 * approval, uninstall — newest first, read from the app's own Runs page by
 * page ("Show more"). Each event opens the run detail page for the deep dive
 * (failure reason, logs); a policy event names its reasons in place.
 */
import "./app-page-panes.css";
import { batch, createEffect, createMemo, createSignal, For, type JSX, on, onCleanup, Show, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { ChevronRight } from "lucide-solid";
import { Badge, Button, Skeleton } from "../../components/ui/index.ts";
import PolicyReasonList from "../../components/run/PolicyReasonList.tsx";
import type { PublicStateVersion, Run, SourceSnapshot } from "../../lib/control-api-core.ts";
import { appRunHistory, type AppHistoryEvent, type AppHistoryKind } from "../../lib/app-page-details.ts";
import { intlLocale, type MessageKey, t } from "../../i18n/index.ts";
import { AppSection, RelativeTime } from "./app-ui.tsx";

const KIND_LABEL: Readonly<Record<AppHistoryKind, MessageKey>> = {
  install: "app.history.install",
  update: "app.history.update",
  rollback: "app.history.rollback",
  version: "app.history.version",
  settings: "app.history.settings",
  change: "app.history.change",
  recovered: "app.history.recovered",
  uninstall: "app.history.uninstall",
  apply_failed: "app.history.applyFailed",
  uninstall_failed: "app.history.uninstallFailed",
  review_failed: "app.history.reviewFailed",
  applying: "app.history.applying",
  policy_blocked: "app.history.policyBlocked",
  approval_waiting: "app.history.approvalWaiting",
};

function failed(kind: AppHistoryKind): boolean {
  return kind === "apply_failed" || kind === "uninstall_failed" || kind === "review_failed" ||
    kind === "policy_blocked";
}

export default function AppHistorySection(props: {
  readonly runs: readonly Run[];
  readonly stateVersions: readonly PublicStateVersion[];
  readonly snapshots: readonly SourceSnapshot[];
  readonly currentVersion?: {
    readonly stateVersionId?: string;
    readonly ref: string;
    readonly commit: string;
  };
  readonly loading: boolean;
  /** The first page could not be read. */
  readonly failed: boolean;
  /** A first-page refresh failed, but previously authorized rows remain visible. */
  readonly refreshFailed: boolean;
  readonly onReload: () => void;
  /** The server has older events to read. */
  readonly hasMore: boolean;
  readonly moreBusy: boolean;
  readonly moreError?: string;
  readonly onMore: () => void;
  readonly onOpenRun: (runId: string, event: MouseEvent & { currentTarget: HTMLAnchorElement }) => void;
}): JSX.Element {
  let disposed = false;
  let listRef: HTMLOListElement | undefined;
  let moreButtonRef: HTMLButtonElement | undefined;
  let moreButtonFocused = false;
  let countBeforeMore = 0;
  let runsAtRefreshRetry: readonly Run[] | undefined;
  let restoreAfterErrorRetry = false;
  onCleanup(() => { disposed = true; });
  const [refreshRetrying, setRefreshRetrying] = createSignal(false);
  const history = createMemo(() =>
    appRunHistory({
      runs: props.runs,
      stateVersions: props.stateVersions,
      snapshots: props.snapshots,
      ...(props.currentVersion ? { current: props.currentVersion } : {}),
    }),
  );
  // Supporting version reads can rename a row after it was focused. Keep
  // its DOM node for the same Run while updating the text and status.
  const [historyRows, setHistoryRows] = createStore<{ events: readonly AppHistoryEvent[] }>({
    events: untrack(history),
  });
  createEffect(() => setHistoryRows("events", reconcile(history(), { key: "key" })));
  createEffect(
    on(
      () => [props.failed, props.refreshFailed, props.runs] as const,
      ([failed, refreshFailed, runs]) => {
        if (!refreshRetrying()) return;
        if (failed || refreshFailed || runs !== runsAtRefreshRetry) {
          setRefreshRetrying(false);
        }
      },
      { defer: true },
    ),
  );
  createEffect(
    on(
      () => [props.moreBusy, props.hasMore] as const,
      ([moreBusy, hasMore], previous) => {
        const wasBusy = previous?.[0] ?? false;
        const hadMore = previous?.[1] ?? hasMore;
        if (!wasBusy && moreBusy) {
          countBeforeMore = historyRows.events.length;
          if (typeof document !== "undefined" && moreButtonRef && document.activeElement === moreButtonRef) {
            moreButtonFocused = true;
          }
          return;
        }
        if (hadMore && !hasMore && moreButtonFocused) {
          moreButtonFocused = false;
          const targetIndex = countBeforeMore;
          queueMicrotask(() => {
            if (disposed || typeof document === "undefined") return;
            const active = document.activeElement;
            if (active && active !== document.body && active !== document.documentElement) return;
            const links = listRef?.querySelectorAll<HTMLAnchorElement>("a.ap-history-event");
            const target = links?.[targetIndex] ?? links?.[links.length - 1] ?? document.getElementById("history-title");
            target?.focus({ preventScroll: true });
          });
        } else if (!moreBusy && !hasMore) {
          moreButtonFocused = false;
        }
      },
    ),
  );
  const showErrorRow = () => props.failed || props.refreshFailed || refreshRetrying();
  createEffect(
    on(showErrorRow, (showing, wasShowing) => {
      if (wasShowing && !showing && restoreAfterErrorRetry) {
        restoreAfterErrorRetry = false;
        queueMicrotask(() => {
          if (disposed || typeof document === "undefined") return;
          const active = document.activeElement;
          if (active && active !== document.body && active !== document.documentElement) return;
          document.getElementById("history-title")?.focus({ preventScroll: true });
        });
      }
    }),
  );
  const reloadHistory = (button?: HTMLButtonElement) => {
    if (props.loading || refreshRetrying()) return;
    restoreAfterErrorRetry = Boolean(
      typeof document !== "undefined" &&
        button &&
        (document.activeElement === button || document.activeElement === document.body),
    );
    if (props.refreshFailed) {
      runsAtRefreshRetry = props.runs;
      batch(() => {
        setRefreshRetrying(true);
        props.onReload();
      });
      queueMicrotask(() => {
        if (!disposed && !props.loading && props.refreshFailed) {
          setRefreshRetrying(false);
          restoreAfterErrorRetry = false;
        }
      });
      return;
    }
    props.onReload();
  };
  // Several operations often share a relative date, even the same minute.
  // Use one formatter per list; touch users shouldn't have to hover for a time.
  const clock = createMemo(() => new Intl.DateTimeFormat(intlLocale(), { timeStyle: "medium" }));
  return (
    <AppSection id="history" title={t("app.history.title")} testId="app-history" busy={props.loading}>
      <Show when={!props.loading || showErrorRow()} fallback={<Skeleton variant="row" count={3} />}>
        <Show when={showErrorRow()}>
          <div class="ap-row-actions">
            <p class="wa-error" role="alert">{t("app.history.loadFailed")}</p>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              busy={props.loading || refreshRetrying()}
              onClick={(event) => reloadHistory(event.currentTarget)}
            >
              {t("common.retry")}
            </Button>
          </div>
        </Show>
        <Show when={!props.failed}>
          <Show
            when={historyRows.events.length > 0}
            fallback={
              // Older pages may still hold events: "nothing yet" only when
              // the server has nothing more to read.
              <p class="ap-muted">{props.hasMore ? t("app.history.emptyPage") : t("app.history.empty")}</p>
            }
          >
            <ol ref={listRef} class="ap-history" data-testid="app-history-list">
              <For each={historyRows.events}>
                {(event) => {
                  const parsedTimestamp = () => Date.parse(event.at);
                  const clockText = () => {
                    const timestamp = parsedTimestamp();
                    return Number.isFinite(timestamp) ? clock().format(timestamp) : undefined;
                  };
                  return (
                    <li class="ap-history-row" data-history-kind={event.kind}>
                      <a
                        class="ap-history-event"
                        href={`/runs/${encodeURIComponent(event.runId)}?from=app-history`}
                        data-app-history-run={event.runId}
                        onClick={(click) => props.onOpenRun(event.runId, click)}
                      >
                        <div class="ap-list-main">
                          <strong>
                            {t(KIND_LABEL[event.kind])}
                            <Show when={event.version}>
                              {(version) => (
                                <>
                                  {" "}
                                  <code>{version()}</code>
                                </>
                              )}
                            </Show>
                          </strong>
                          <span class="ap-muted ap-history-time">
                            <RelativeTime iso={event.at} />
                            <Show when={clockText()}>
                              {(time) => <>{" · "}{time()}</>}
                            </Show>
                          </span>
                          <Show when={event.policyReasons}>
                            {(reasons) => <PolicyReasonList reasons={reasons()} title={false} class="ap-history-reasons" />}
                          </Show>
                        </div>
                        <Show when={failed(event.kind)}>
                          <Badge tone="danger">{t("app.history.failedBadge")}</Badge>
                        </Show>
                        <Show when={event.kind === "applying"}>
                          <Badge tone="info">{t("app.history.runningBadge")}</Badge>
                        </Show>
                        <Show when={event.kind === "approval_waiting"}>
                          <Badge tone="warn">{t("app.history.waitingBadge")}</Badge>
                        </Show>
                        <span class="ap-history-link">
                          {t("app.history.details")}
                          <ChevronRight size={14} aria-hidden="true" />
                        </span>
                      </a>
                    </li>
                  );
                }}
              </For>
            </ol>
          </Show>
          <Show when={props.hasMore}>
            <div class="ap-row-actions">
              <Button
                ref={moreButtonRef}
                variant="ghost"
                size="sm"
                type="button"
                busy={props.moreBusy}
                onFocus={() => { moreButtonFocused = true; }}
                onBlur={(event) => {
                  if (event.relatedTarget) moreButtonFocused = false;
                }}
                onClick={() => {
                  countBeforeMore = historyRows.events.length;
                  if (typeof document !== "undefined" && moreButtonRef && document.activeElement === moreButtonRef) {
                    moreButtonFocused = true;
                  }
                  props.onMore();
                }}
              >
                {t("app.history.more")}
              </Button>
            </div>
          </Show>
          <Show when={props.moreError}>
            {(message) => <p class="wa-error" role="alert">{message()}</p>}
          </Show>
        </Show>
      </Show>
    </AppSection>
  );
}
