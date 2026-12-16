/**
 * アカウント > 利用量: the signed-in person's recorded usage, in plain words.
 * An amount Takosumi has not priced is shown as unknown, never as zero. The
 * optional workspace branch remains for legacy callers and is not exposed on
 * the Account page.
 *
 * Optional commercial account management is activated by a platform extension
 * contribution. The dashboard owns its native presentation while the extension
 * remains the sole owner of prices, payment processing, tax policy, and
 * billing records.
 */
import "../../../styles/settings-surface.css";
import "../connections/ConnectionUsageBlock.css";
import "./account-usage.css";
import { groupLoadedUsage, rollingSlotTime, usageDateRange, usageEstimate } from "./usage-summary.ts";
import {
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  ErrorBoundary,
  For,
  lazy,
  Match,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { A } from "@solidjs/router";
import { Portal } from "solid-js/web";
import { ArrowDown, ChevronDown, ExternalLink } from "lucide-solid";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
import { listViewport, onListInteraction, restoreListFocus } from "../../../lib/list-return.ts";
import { createVisibleUsageObserver } from "../connections/visible-usage.ts";
import {
  formatBillingNumber,
  formatUsdMicros,
  usageUsdMicros,
} from "../../../lib/billing-format.ts";
import {
  ControlApiError,
  ControlReadTransportError,
  getConnectionUsage,
  getWorkspaceBilling,
  listProviderConnections,
  listWorkspacePage,
  listWorkspaceUsagePage,
  listPersonalUsagePage,
  type ConnectionUsageSummary,
  type ProviderConnection,
  type RunQuotaUsageSummary,
  type UsageEvent,
} from "../../../lib/control-api.ts";
import { readableProviderSourceLabel } from "../../../lib/provider-labels.ts";
import ConnectionUsageBlock from "../connections/ConnectionUsageBlock.tsx";
import {
  loadPlatformContributions,
  platformContributionDescription,
  platformContributionLabel,
  platformContributionsForSlot,
  type PlatformContribution,
} from "../../../lib/platform-contributions.ts";
import { hasPlatformExtensionCapability } from "../../../lib/runtime-capabilities.ts";
import { isKnownSharedAuthRoutePresent, SharedAuthSessionPreflightError } from "../../../lib/shared-auth-session-preflight.ts";
import { currentSessionCheck, readSession } from "../../account/lib/session.ts";
import { listWorkspacesCached } from "../../../lib/workspace-list.ts";
import { createServiceNames } from "../../../lib/service-names.ts";
import { formatDateTime, intlLocale, locale, type MessageKey, t } from "../../../i18n/index.ts";
import {
  Button,
  Card,
  CardHeader,
  CardSection,
  Skeleton,
  Toast,
} from "../../../components/ui/index.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../../lib/chunk-reload.ts";
import { friendlyError } from "../../../lib/error-copy-core.ts";
import { createOfflineState, OfflineRouteError } from "../../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../../lib/route-module.ts";
import RelativeTime from "../../account/components/RelativeTime.tsx";
import {
  quotaBalance,
  remainingRuns,
  runQuotaDisplayRows,
  runQuotaDurationLabel,
  type RunQuotaDisplayRow,
} from "../../account/lib/run-quota.ts";

const CommercialBillingPanel = lazy(
  routeModule(() => import("../../../components/billing/CommercialBillingPanel.tsx")),
);

function CommercialBillingLoadError(props: {
  readonly err: unknown;
  readonly reset: () => void;
}) {
  const unrequested = props.err instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.err)) || isLikelyStaleAssetError(props.err));
  const offline = createOfflineState();
  if (staleAsset) {
    if (!offline()) reloadForStaleAsset(props.err);
    onCleanup(() => cancelDashboardRecovery(props.err));
  }
  const handleRetry = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    if (offline()) return;
    const container = event.currentTarget.closest<HTMLElement>(".acct-stack");
    const hadFocus = document.activeElement === event.currentTarget;
    props.reset();
    if (!hadFocus) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const next =
        container?.querySelector<HTMLElement>(
          '.wb-billing-native button:not([disabled]), [data-testid="commercial-billing-load-error"] button:not([disabled])',
        ) ?? document.getElementById("main");
      next?.focus({ preventScroll: true });
    });
  };
  return (
    <div data-testid="commercial-billing-load-error">
      <Toast tone="error">
        {offline() || unrequested
          ? t("errorBoundary.routeOffline")
          : t("billing.commercial.loadError", {
              message: friendlyError(props.err, t).message,
            })}
        <Show
          when={staleAsset}
          fallback={
            <Button
              size="sm"
              variant="secondary"
              type="button"
              disabled={offline()}
              onClick={handleRetry}
            >
              {t("common.retry")}
            </Button>
          }
        >
          <Button
            size="sm"
            variant="secondary"
            type="button"
            busy={checkingDashboardAsset(props.err)}
            disabled={offline()}
            onClick={() => reloadDashboard(props.err)}
          >
            {t("errorBoundary.reload")}
          </Button>
        </Show>
      </Toast>
    </div>
  );
}

/** What Takosumi did with legacy workspace usage, by billing mode. */
const MODE_KEY: Record<string, MessageKey> = {
  disabled: "billing.mode.disabled",
  showback: "billing.mode.showback",
};
class UsageOrderChanged extends Error {}
const USAGE_PAGE_SIZE = 25;
const CLOUD_PAGE_SIZE = 12;

function temporaryReadFailure(error: unknown) {
  return error instanceof ControlReadTransportError || (error instanceof ControlApiError &&
    ((error.status === 0 && error.code === "request_timeout") ||
      error.status === 408 || error.status === 429 || error.status >= 500));
}

// The clock can retire a hint, but it cannot grant a run or trigger an API
// request. A thirty-day window can outlast a single browser timeout.
function SlotEstimate(props: { readonly at: number }) {
  const [elapsed, setElapsed] = createSignal(props.at <= Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    clearTimeout(timer);
    const left = props.at - Date.now();
    setElapsed(left <= 0);
    if (left > 0) timer = setTimeout(check, Math.min(left, 2_147_483_647));
  };
  onMount(() => {
    check();
    document.addEventListener("visibilitychange", check);
    onCleanup(() => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    });
  });
  const iso = new Date(props.at).toISOString();
  return (
    <span class="usage-slot" role="status">
      <Show when={!elapsed()} fallback={t("billing.quota.checkNow")}>
        {t("billing.quota.estimatedSlot")}{" "}
        <time datetime={iso}>{formatDateTime(iso)}</time>
      </Show>
    </span>
  );
}

export default function BillingTab(props: { readonly workspaceId?: string; readonly actionTarget?: HTMLElement }) {
  const [billing, { refetch }] = createResource(
    () => props.workspaceId ?? null,
    (workspaceId) => workspaceId ? getWorkspaceBilling(workspaceId) : undefined,
  );
  const [contributions] = createResource(loadPlatformContributions);
  const appNames = createServiceNames(() => props.workspaceId, locale);
  const [usageRows, setUsageRows] = createSignal<readonly UsageEvent[]>([]);
  // Keep disclosure choices while comparing the same history. Only app keys
  // survive a view switch; the inactive list and its rows are unmounted.
  const [expandedApps, setExpandedApps] = createSignal<ReadonlySet<string>>(new Set());
  const [usageCursor, setUsageCursor] = createSignal<string | undefined>();
  const [historyOrder, setHistoryOrder] = createSignal<"created_desc">();
  const [runQuota, setRunQuota] = createSignal<RunQuotaUsageSummary | undefined>();
  type UsageRead = "history" | "more" | "quota";
  const [usageRead, setUsageRead] = createSignal<UsageRead>();
  const usageLoading = () => usageRead() !== undefined;
  const [quotaFailed, setQuotaFailed] = createSignal(false);
  const [usageLoaded, setUsageLoaded] = createSignal(false);
  const [usageError, setUsageError] = createSignal<string | undefined>();
  const [usageUnsupported, setUsageUnsupported] = createSignal(false);
  const [moreFailed, setMoreFailed] = createSignal(false);
  const [reachedEnd, setReachedEnd] = createSignal(false);
  const [historySettled, setHistorySettled] = createSignal(false);
  const [providerRows, setProviderRows] = createSignal<readonly ProviderConnection[]>([]);
  const [otherProviders, setOtherProviders] = createSignal<readonly ProviderConnection[]>([]);
  const [providerList, setProviderList] = createSignal<"hidden" | "ready" | "failed" | "retrying">("hidden");
  const showClouds = () => historySettled() && providerList() !== "hidden";
  const nextCloudCount = () => Math.min(CLOUD_PAGE_SIZE, otherProviders().length);
  const observeUsage = createVisibleUsageObserver();
  let cloudHeading: HTMLHeadingElement | undefined;

  const current = createMemo(() => (billing.error ? undefined : billing()));
  const mode = createMemo(() => current()?.settings.mode ?? "disabled");
  const billingContributions = createMemo(() =>
    platformContributionsForSlot(readyOrUndefined(contributions), "workspace.billing"),
  );
  /** Billing is readable by the workspace's owners and admins only. */
  const forbidden = () =>
    billing.error instanceof ControlApiError && billing.error.status === 403;
  const commercialBillingEnabled = createMemo(
    () =>
      hasPlatformExtensionCapability("billing.commercial.v1") &&
      billingContributions().some((contribution) => contribution.presentation === "native"),
  );
  const hostedBillingEnabled = () => !props.workspaceId &&
    isKnownSharedAuthRoutePresent() && billingContributions().some(isHostedBillingLink);
  const workspaceReadOwner = new AbortController();
  onCleanup(() => workspaceReadOwner.abort());

  // The Hosted link uses the oldest active personal Workspace that Control
  // currently lists for the caller and that the canonical subject owns.
  const [hostedBillingWorkspace] = createResource(hostedBillingEnabled, async () => {
    const session = readSession();
    if (!session) return undefined;
    const signal = workspaceReadOwner.signal;
    const sameSession = currentSessionCheck();
    const isCurrent = () => !signal.aborted && sameSession();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    try {
      while (isCurrent()) {
        const page = await listWorkspacePage({ cursor, order: "created_asc" }, { isCurrent, signal });
        if (!isCurrent()) return undefined;
        const owned = page.workspaces.find((workspace) =>
          workspace.type === "personal" && workspace.ownerUserId === session.subject && !workspace.archivedAt);
        if (owned) return owned.id;
        if (!page.nextCursor || seenCursors.has(page.nextCursor)) return undefined;
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    } catch {
      // The account usage view is still available when the optional link cannot be resolved.
    }
    return undefined;
  });

  // Native commercial extensions retain their existing Workspace reference.
  const [billingWorkspace, { refetch: refetchBillingWorkspace }] = createResource(
    () => props.workspaceId || (commercialBillingEnabled() ? "personal" : null),
    async (scope: string, { refetching }): Promise<string | undefined> => {
      if (scope !== "personal") return scope;
      const session = readSession();
      if (!session) return undefined;
      const stillCurrent = currentSessionCheck();
      const identities = new Set([session.subject, session.primaryAccountId]);
      const workspaces = await listWorkspacesCached(
        refetching ? { force: true } : undefined,
      );
      if (!stillCurrent()) return undefined;
      const owned = workspaces.filter((workspace) =>
        workspace.type === "personal" && identities.has(workspace.ownerUserId) && !workspace.archivedAt);
      return owned.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0]?.id;
    },
  );

  const sessionIsCurrent = currentSessionCheck();
  const workspaceId = props.workspaceId;
  const isCurrent = () => !workspaceReadOwner.signal.aborted && sessionIsCurrent() && props.workspaceId === workspaceId;

  const temporaryDetailFailure = (error: unknown) => temporaryReadFailure(error) || error instanceof TypeError ||
    (error instanceof SharedAuthSessionPreflightError && error.status === 503);
  const nameScope = {
    isCurrent,
    signal: workspaceReadOwner.signal,
    temporary: temporaryDetailFailure,
  };

  const loadUsage = async (read: UsageRead) => {
    if (usageLoading() || !isCurrent()) return;
    const append = read === "more";
    setUsageRead(read);
    setQuotaFailed(false);
    setUsageError(undefined);
    setUsageUnsupported(false);
    try {
      const options = {
        signal: workspaceReadOwner.signal,
        limit: read === "quota" ? 1 : USAGE_PAGE_SIZE,
        // Ask the store for the newest page. Sorting the first 25 on the
        // client would still hide the latest activity from long histories.
        ...(!props.workspaceId && read !== "quota"
          ? { order: append ? historyOrder() : "created_desc" as const }
          : {}),
        ...(append && usageCursor() ? { cursor: usageCursor() } : {}),
      };
      const page = props.workspaceId
        ? await listWorkspaceUsagePage(props.workspaceId, options)
        : await listPersonalUsagePage(undefined, options);
      if (!isCurrent()) return;
      if (read === "quota") {
        setRunQuota(page.runQuota);
        return;
      }
      // Older hosts ignore the order parameter. Keep their cursors in
      // default order and never append pages from opposite directions.
      if (append && page.appliedOrder !== historyOrder()) throw new UsageOrderChanged();
      setHistoryOrder(page.appliedOrder);
      setMoreFailed(false);
      // Names can arrive independently. Only look up apps present in the
      // authorized history, without holding up amounts or the quota readout.
      void appNames.include(page.usageEvents.flatMap(event => event.capsuleId ?? []), nameScope);
      setUsageRows((rows) =>
        append ? [...rows, ...page.usageEvents] : page.usageEvents,
      );
      setUsageCursor(page.nextCursor);
      setReachedEnd(append && !page.nextCursor);
      if (page.runQuota !== undefined || !append) {
        setRunQuota(page.runQuota);
      }
      setUsageLoaded(true);
    } catch (error) {
      if (!isCurrent()) return;
      if (read === "quota" && temporaryDetailFailure(error)) {
        setQuotaFailed(true);
        return;
      }
      // A temporary failure on page N need not discard pages 1..N-1.
      // A refused read still takes the normal failure path.
      if (append && temporaryDetailFailure(error)) {
        setMoreFailed(true);
        return;
      }
      setMoreFailed(false);
      appNames.clear();
      setExpandedApps(new Set<string>());
      setUsageRows([]);
      setUsageCursor(undefined);
      setRunQuota(undefined);
      if (error instanceof UsageOrderChanged) setUsageError(t("billing.usage.orderChanged"));
      else if (error instanceof ControlApiError && error.status === 404) setUsageUnsupported(true);
      else setUsageError(friendlyError(error, t).message);
    } finally {
      if (isCurrent()) {
        setUsageRead(undefined);
        setHistorySettled(true);
      }
    }
  };

  // Refresh just the count the user asked about. A successful read must
  // not collapse an open app, reset a history cursor or replace its rows.
  async function refreshQuota(button: HTMLButtonElement) {
    if (workspaceId || usageLoading() || !isCurrent()) return;
    const section = button.closest<HTMLElement>(".usage-limits");
    let restore = document.activeElement === button;
    const stop = onListInteraction(event => {
      // Pressing the same busy button again does not move the user away.
      if (event.target === button && (event.type === "pointerdown" ||
        (event instanceof KeyboardEvent && (event.key === "Enter" || event.key === " ")))) return;
      restore = false;
    });
    try {
      await loadUsage("quota");
    } finally {
      stop();
    }
    if (!restore || !isCurrent() || document.hidden || button.isConnected || document.activeElement !== document.body) return;
    const target = section?.isConnected ? section : document.querySelector<HTMLElement>(".acct-account h1");
    if (target) restoreListFocus(target);
  }

  async function retryNames(button: HTMLButtonElement) {
    if (!isCurrent() || !appNames.retryable() || appNames.loading()) return;
    const history = button.closest(".acct-usage-history");
    const row = history?.querySelector(".usage-name-unavailable")?.closest<HTMLElement>(".usage-event, .usage-app");
    let restore = document.activeElement === button;
    const stop = onListInteraction(() => { restore = false; });
    try {
      await appNames.include([], nameScope, true);
    } finally {
      stop();
    }
    if (restore && isCurrent() && !document.hidden && !button.isConnected &&
      document.activeElement === document.body && row?.isConnected) restoreListFocus(row);
  }

  async function loadMore(button: HTMLButtonElement, keyboard: boolean) {
    const history = button.closest(".acct-usage-history");
    if (!history || usageLoading() || !isCurrent()) return;

    // Each open app has its own tail. Remember those rows, not the total
    // event count, since one page may extend several groups or just totals.
    const tails = Array.from(history.querySelectorAll(".usage-events > :last-child")).reverse();
    const lastApp = history.querySelector(".usage-by-app > :last-child");
    const active = document.activeElement;
    let interrupted = false;
    const stop = onListInteraction(() => { interrupted = true; });
    try {
      await loadUsage("more");
    } finally {
      stop();
    }
    if (interrupted || !isCurrent() || !history.isConnected || document.hidden ||
      moreFailed() || !usageRows().length) return;
    // Removing the final button sends focus to body. Any other focus
    // change belongs to the user or to a different control.
    const pagerRemoved = !button.isConnected && document.activeElement === document.body;
    if (document.activeElement !== active && !pagerRemoved) return;

    const first = tails.find(row => row.nextElementSibling)?.nextElementSibling
      ?? lastApp?.nextElementSibling?.querySelector(".usage-app")
      ?? history.querySelector(".usage-end");
    if (!(first instanceof HTMLElement)) return;
    if (keyboard && active === button) {
      restoreListFocus(first);
      return;
    }
    // A tap should not move focus. Reveal only a row obscured by the tab bar.
    const viewport = listViewport(first);
    const rect = first.getBoundingClientRect();
    const delta = Math.min(rect.bottom - viewport.bottom + 8, rect.top - viewport.top - 8);
    if (delta > 0 && rect.top < window.innerHeight) window.scrollBy({ top: delta, behavior: "instant" });
  }

  const loadProviderRows = async (retry?: HTMLButtonElement) => {
    if (!isCurrent() || providerList() === "retrying") return;
    if (retry) setProviderList("retrying");
    try {
      const connections = await listProviderConnections(workspaceId, {
        signal: workspaceReadOwner.signal,
        isCurrent,
        // Only the canonical list supports the server-confirmed read.
        // Usage requests and an explicit retry keep their normal preflight.
        reuseRecentSharedAuthProbe: !retry,
      });
      if (!isCurrent()) return;
      const owned = connections.filter(row => row.scope !== "operator" && row.status === "verified");
      // Removing an unsupported row must not initiate a new read. The next
      // batch is an explicit choice, even if every row above was unsupported.
      setProviderRows(owned.slice(0, CLOUD_PAGE_SIZE));
      setOtherProviders(owned.slice(CLOUD_PAGE_SIZE));
      if (retry && document.activeElement === retry) cloudHeading?.focus({ preventScroll: true });
      setProviderList(owned.length || retry ? "ready" : "hidden");
    } catch (error) {
      // Connection discovery still reports an interrupted fetch as TypeError.
      // Retry only this optional list, with no cached connections to reveal.
      if (!isCurrent()) return;
      const retryable = error instanceof TypeError || temporaryReadFailure(error) ||
        (error instanceof SharedAuthSessionPreflightError && error.status === 503);
      setProviderList(retryable ? "failed" : "hidden");
    }
  };

  function moreClouds(button: HTMLButtonElement, keyboard: boolean) {
    if (!isCurrent() || !nextCloudCount()) return;
    const section = button.closest("section");
    const index = providerRows().length;
    const moveFocus = keyboard && document.activeElement === button;
    const more = otherProviders();
    setProviderRows(rows => [...rows, ...more.slice(0, CLOUD_PAGE_SIZE)]);
    setOtherProviders(more.slice(CLOUD_PAGE_SIZE));
    const first = section?.querySelectorAll<HTMLElement>(".acct-row-title strong")[index];
    if (first && moveFocus) restoreListFocus(first);
  }

  function CloudUsageRow(row: { readonly connection: ProviderConnection }) {
    const [usage, setUsage] = createSignal<ConnectionUsageSummary>();
    const [reading, setReading] = createSignal(false);
    let name: HTMLElement | undefined;
    let removed = false;
    onCleanup(() => { removed = true; });

    const read = async (retry?: HTMLButtonElement) => {
      if (removed || reading() || !isCurrent()) return;
      setReading(true);
      let result: ConnectionUsageSummary;
      try {
        result = await getConnectionUsage(row.connection.id, { signal: workspaceReadOwner.signal, isCurrent });
      } catch {
        result = { status: "unavailable" };
      }
      if (removed || !isCurrent()) return;
      const restore = retry && document.activeElement === retry;
      if (result.status === "unsupported") {
        if (restore || document.activeElement === name) {
          const next = name?.closest("li")?.nextElementSibling?.querySelector<HTMLElement>(".acct-row-title strong");
          (next ?? cloudHeading)?.focus({ preventScroll: true });
        }
        setProviderRows(rows => rows.filter(item => item !== row.connection));
        return;
      }
      if (restore && result.status === "available") name?.focus({ preventScroll: true });
      setUsage(result);
      setReading(false);
    };
    return (
      <li
        class="acct-row tg-card"
        aria-busy={reading() ? "true" : undefined}
        ref={element => observeUsage(element, () => void read())}
      >
        <div class="acct-row-main">
          <div class="acct-row-title">
            <strong ref={name} tabindex="-1">
              {cloudConnectionLabel(row.connection)}
            </strong>
            <Show when={usage()?.status === "available" && usage()?.asOf}>{(date) => (
              <time class="usage-note" datetime={date()}>{t("conn.usage.asOf", { time: formatDateTime(date()) })}</time>
            )}</Show>
          </div>
          <Show when={usage()} fallback={<span class="muted">{t("common.loading")}</span>}>
            {(summary) => <ConnectionUsageBlock usage={summary()} timestampInHeading />}
          </Show>
          <Show when={usage()?.status === "unavailable"}>
            <Button type="button" variant="secondary" size="sm" busy={reading()}
              onClick={event => void read(event.currentTarget)}>
              {reading() ? t("common.loading") : t("conn.usage.retry")}
            </Button>
          </Show>
        </div>
      </li>
    );
  }
  // Start the history now. Optional live summaries can follow independently.
  onMount(() => void loadUsage("history"));
  onMount(() => void loadProviderRows());
  onMount(() => {
    if (
      hasPlatformExtensionCapability("billing.commercial.v1") &&
      (typeof navigator === "undefined" || navigator.onLine !== false)
    ) {
      void CommercialBillingPanel.preload().catch(() => {});
    }
  });

  const amount = (event: UsageEvent) =>
    event.ratingStatus === "rated"
      ? formatUsdMicros(usageUsdMicros(event))
      : t("billing.usage.amountUnknown");

  const quotaRows = createMemo(() => runQuotaDisplayRows(runQuota(), "usage"));
  const isWindow = (row: RunQuotaDisplayRow) => row.key === "today" || row.key === "month";
  const windows = createMemo(() => quotaRows().filter(isWindow).map(row => ({
    ...row, balance: quotaBalance(row.used, row.limit),
  })));
  const remaining = createMemo(() => remainingRuns(windows()));
  const atCapacity = () => capacities().some(row =>
    row.key === "active" && row.limit > 0 && row.used >= row.limit);
  const exhausted = createMemo(() => windows().filter(row => row.balance?.remaining === 0));
  const slotTime = () => !props.workspaceId && !atCapacity() && remaining() === 0 &&
    exhausted().every(row => row.used === row.limit) ? rollingSlotTime(runQuota()?.rollingSlotEstimateAt) : undefined;
  const capacities = createMemo(() => quotaRows().filter(row => !isWindow(row)));
  const ratio = (row: RunQuotaDisplayRow) => t(row.ratioKey, {
    used: formatBillingNumber(row.used),
    limit: formatBillingNumber(row.limit),
  });
  const durationLabel = () => runQuotaDurationLabel(runQuota());
  const [byApp, setByApp] = createSignal(false);
  const [explainLimits, setExplainLimits] = createSignal(false);
  const limitNote = createUniqueId();
  const hasPrice = createMemo(() => usageRows().some(event => event.ratingStatus === "rated"));
  const loadedEstimate = createMemo(() => usageEstimate(usageRows()));
  const recordDates = createMemo(() => historyOrder() === "created_desc"
    ? usageDateRange(usageRows(), intlLocale())
    : undefined);
  const unknownNames = createMemo(() => {
    const labels = new Map<string, number>();
    if (appNames.loading()) return labels;
    for (const { capsuleId } of usageRows()) {
      if (capsuleId && !appNames.names().has(capsuleId) && !labels.has(capsuleId)) {
        labels.set(capsuleId, labels.size + 1);
      }
    }
    return labels;
  });
  function AppTitle(props: { readonly id?: string }) {
    const name = () => {
      if (!props.id) return t("billing.usage.noApp");
      const title = appNames.names().get(props.id);
      if (title) return title;
      const number = unknownNames().get(props.id);
      return t("billing.usage.removedApp") + (number && unknownNames().size > 1 ? " (" + number + ")" : "");
    };
    return (
      <Show when={!props.id || appNames.names().has(props.id) || !appNames.loading()} fallback={
        <span class="usage-name-pending" role="img" aria-label={t("billing.usage.appPending")} />
      }>
        <span classList={{ "usage-name-unavailable": !!props.id && !appNames.names().has(props.id) }}>{name()}</span>
      </Show>
    );
  }
  const countLabel = (count: number) => count === 1
    ? t("billing.usage.recordOne")
    : t("billing.usage.records", { count: formatBillingNumber(count) });

  const recordCount = createMemo(() => {
    const total = countLabel(usageRows().length);
    const estimate = loadedEstimate();
    if (!estimate) {
      if (recordDates()) return total;
      return byApp() ? t("billing.usage.subtitle", { records: total }) : undefined;
    }
    return estimate.priced === usageRows().length
      ? t("billing.usage.allPriced", { records: total })
      : t("billing.usage.pricedSubset", { records: formatBillingNumber(estimate.priced), total });
  });

  function Events(list: { readonly rows: readonly UsageEvent[]; readonly insideApp?: boolean }) {
    return (
      <ul class="usage-events">
        <For each={list.rows}>{(event) => (
          <li class="usage-event" tabindex="-1">
            <div class="usage-event-summary">
              <strong>{list.insideApp ? usageKindLabel(event.kind) : <AppTitle id={event.capsuleId} />}</strong>
              <div class="usage-event-meta">
                <Show when={list.insideApp} fallback={
                  <><span>{usageKindLabel(event.kind)}</span><RelativeTime iso={event.createdAt} /></>
                }>
                  <time datetime={event.createdAt}>{formatDateTime(event.createdAt)}</time>
                </Show>
              </div>
            </div>
            <div class="acct-row-amount">
              <strong>{usageQuantity(event)}</strong>
              <Show when={hasPrice()}>
                <span>
                  <Show when={event.ratingStatus === "rated"}>{t("billing.usage.estimate")} </Show>
                  <span>{amount(event)}</span>
                </span>
              </Show>
            </div>
          </li>
        )}</For>
      </ul>
    );
  }

  function UsageByApp() {
    const groups = createMemo(() => groupLoadedUsage(usageRows()));
    return (
      <ul class="usage-by-app">
        <For each={[...groups().keys()]}>{(key) => {
          const group = () => groups().get(key)!;
          const estimate = createMemo(() => usageEstimate(group().events));
          const open = () => expandedApps().has(key);
          const detailsId = createUniqueId();
          const toggle = (button: HTMLButtonElement) => {
            const next = new Set(expandedApps());
            if (open()) next.delete(key);
            else next.add(key);
            setExpandedApps(next);
            if (!open()) return;
            // Keep the first record visible above the phone tabs. Never move
            // the list again when names, pages or optional cloud data arrive.
            queueMicrotask(() => {
              if (!button.isConnected || !open()) return;
              const first = button.nextElementSibling?.querySelector(".usage-event");
              if (!first) return;
              const viewport = listViewport(button);
              const distance = Math.min(
                first.getBoundingClientRect().bottom - viewport.bottom + 8,
                button.getBoundingClientRect().top - viewport.top - 8,
              );
              if (distance > 0) window.scrollBy({ top: distance, behavior: "instant" });
            });
          };
          return (
            <li>
              <button
                type="button"
                class="usage-app"
                aria-expanded={open()}
                aria-controls={detailsId}
                onClick={event => toggle(event.currentTarget)}
              >
                <span class="usage-app-label">
                  <strong><AppTitle id={key} /></strong>
                  <span>{countLabel(group().events.length)}</span>
                  <Show when={estimate()}>{(value) => (
                    <span class="usage-estimate">
                      {t("billing.usage.estimate")} {formatUsdMicros(value().micros)}
                      <Show when={value().priced < group().events.length}>
                        {" "}{t("billing.usage.pricedOnly", {
                          records: formatBillingNumber(value().priced), total: countLabel(group().events.length),
                        })}
                      </Show>
                    </span>
                  )}</Show>
                </span>
                <span class="usage-app-totals">
                  <Show when={group().minutes !== undefined}>
                    <span>{t("billing.usage.totalMinutes", { quantity: formatBillingNumber(group().minutes!) })}</span>
                  </Show>
                  <Show when={group().operations !== undefined}>
                    <span>{group().operations === 1 ? t("billing.usage.oneOperation") :
                      t("billing.usage.totalOperations", { quantity: formatBillingNumber(group().operations!) })}</span>
                  </Show>
                </span>
                <ChevronDown size={18} aria-hidden="true" />
              </button>
              <div id={detailsId} hidden={!open()}>
                <Show when={open()}><Events rows={group().events} insideApp /></Show>
              </div>
            </li>
          );
        }}</For>
      </ul>
    );
  }

  return (
    <div class="acct-stack">
      <Switch>
        <Match when={props.workspaceId && forbidden()}>
          <Card>
            <CardHeader
              title={t("billing.title")}
              subtitle={t("billing.ownersOnly")}
            />
          </Card>
        </Match>
        <Match when={props.workspaceId && billing.error}>
          <Toast tone="error">
            {t("billing.loadError", {
              message: friendlyError(billing.error, t).message,
            })}
            <Button size="sm" variant="secondary" onClick={() => void refetch()}>
              {t("common.retry")}
            </Button>
          </Toast>
        </Match>
        <Match when={!contributions.loading && props.workspaceId && current() && !commercialBillingEnabled()}>
          <Card>
            <CardHeader title={t("billing.title")} />
            <CardSection>
              <p>{t(MODE_KEY[mode()] ?? "billing.mode.disabled")}</p>
              <p class="muted">{t("billing.cloudCosts")}</p>
            </CardSection>
          </Card>
        </Match>
      </Switch>

      <Show when={billingWorkspace.error}>
        <Toast tone="error">
          {friendlyError(billingWorkspace.error, t).message}
          <Button
            size="sm"
            variant="secondary"
            busy={billingWorkspace.loading}
            onClick={() => void refetchBillingWorkspace()}
          >
            {t("common.retry")}
          </Button>
        </Toast>
      </Show>
      <For each={billingContributions()}>
        {(contribution) => {
          const label = () =>
            platformContributionLabel(contribution, intlLocale());
          const description = () =>
            platformContributionDescription(contribution, intlLocale());
          const descriptionId = createUniqueId();
          const accountHostedLink = () => !props.workspaceId && isHostedBillingLink(contribution);
          const workspace = () => accountHostedLink()
            ? hostedBillingEnabled() && !hostedBillingWorkspace.loading && hostedBillingWorkspace()
            : readyOrUndefined(billingWorkspace);
          return (
            <Show when={workspace()} keyed>
              {(workspaceId) => (
                <Switch>
                  <Match
                    when={
                      contribution.presentation === "native" &&
                      hasPlatformExtensionCapability("billing.commercial.v1")
                    }
                  >
                    <ErrorBoundary
                      fallback={(err, reset) => (
                        <CommercialBillingLoadError err={err} reset={reset} />
                      )}
                    >
                      <Suspense fallback={<Skeleton variant="card" count={2} />}>
                        <CommercialBillingPanel
                          basePath={contribution.href}
                          workspaceId={workspaceId}
                          title={label()}
                          description={description()}
                        />
                      </Suspense>
                    </ErrorBoundary>
                  </Match>
                  <Match when={contribution.presentation === "inline-frame"}>
                    <InlinePlatformContribution
                      contribution={contribution}
                      workspaceId={workspaceId}
                    />
                  </Match>
                  <Match when={accountHostedLink() && props.actionTarget}>
                    {(target) => (
                      // The owned Workspace may arrive long after the usage rows.
                      // Keep the action in the navigation row to avoid moving them.
                      <Portal mount={target()}>
                        <a
                          class="usage-billing-link"
                          href={platformContributionHref(contribution, workspaceId)}
                          rel="external"
                          aria-label={label()}
                          aria-describedby={description() ? descriptionId : undefined}
                        >
                          <span>{label()} <ExternalLink size={14} aria-hidden="true" /></span>
                          <Show when={description()}>{(details) => (
                            <span id={descriptionId}>{details()}</span>
                          )}</Show>
                        </a>
                      </Portal>
                    )}
                  </Match>
                  <Match when={!accountHostedLink()}>
                    <Card>
                      <CardHeader title={label()} subtitle={description()} />
                      <a
                        class="tg-btn tg-btn-secondary"
                        href={platformContributionHref(
                          contribution,
                          workspaceId,
                        )}
                        rel="external"
                      >
                        {label()}
                        <ExternalLink size={14} aria-hidden="true" />
                      </a>
                    </Card>
                  </Match>
                </Switch>
              )}
            </Show>
          );
        }}
      </For>

      <Show when={quotaRows().length > 0 || durationLabel()}>
        <section class="usage-limits" data-testid="run-quota-summary" tabindex="-1" aria-labelledby="usage-limits-title">
          <div class="usage-limit-header">
            <div class="usage-headroom">
              <h2 class="acct-list-title" id="usage-limits-title">
                {t(windows().length ? "billing.quota.runLimits" : "billing.quota.limits")}
              </h2>
              <Show when={remaining() !== undefined}>
                <strong class="usage-remaining" aria-live="polite" aria-atomic="true">{t("billing.quota.remainingRuns", {
                  count: formatBillingNumber(remaining()!),
                })}</strong>
              </Show>
            </div>
            <Show when={windows().length}>
              <button type="button" class="usage-explain" aria-expanded={explainLimits()} aria-controls={limitNote}
                onClick={() => setExplainLimits(value => !value)}>
                {t("billing.quota.how")} <ChevronDown size={15} aria-hidden="true" />
              </button>
            </Show>
          </div>
          <Show when={exhausted().length > 0 || atCapacity()}>
            <div class="usage-check">
              <div class="usage-limit-notice">
                <Show when={exhausted().length === 1}>
                  <p class="usage-note">{t("billing.quota.exhausted", { period: t(exhausted()[0]!.labelKey) })}</p>
                </Show>
                <Show when={exhausted().length > 0 && windows().length > 1}>
                  <p class="usage-note">{t(slotTime() ? "billing.quota.bothShort" : "billing.quota.bothWindows")}</p>
                </Show>
                <Show when={atCapacity()}>
                  <p class="usage-note">{t("billing.quota.atCapacity")}</p>
                </Show>
                <Show when={slotTime()} keyed>{at => <SlotEstimate at={at} />}</Show>
              </div>
              <Show when={!props.workspaceId}>
                <button type="button" class="tg-btn tg-btn-secondary"
                  aria-busy={usageRead() === "quota" ? "true" : undefined}
                  aria-disabled={usageLoading() ? "true" : undefined}
                  onClick={event => void refreshQuota(event.currentTarget)}>
                  {t(usageRead() === "quota" ? "billing.quota.checking" : "billing.quota.refresh")}
                </button>
              </Show>
            </div>
            <Show when={quotaFailed()}>
              <p role="alert" class="usage-note">{t("billing.quota.refreshFailed")}</p>
            </Show>
          </Show>
          <p class="usage-note" id={limitNote} hidden={!explainLimits()}>
            <Show when={windows().length > 1 && remaining() !== undefined}>
              {t("billing.quota.limitingWindow")}{" "}
            </Show>
            {t("billing.quota.explanation")}
          </p>
          <Show when={windows().length}>
            <div class="usage-windows">
              <For each={windows()}>{(row) => (
                <div class="usage-window" data-quota-metric={row.key}>
                  <span class="usage-period">{t(row.labelKey)}</span>
                  <Show when={row.balance}>{(value) => (
                    <span class="usage-track" classList={{ "usage-full": value().remaining === 0 }} aria-hidden="true">
                      <span style={{ width: value().usedPercent + "%" }} />
                    </span>
                  )}</Show>
                  <span class="usage-ratio">{t("billing.quota.used", { ratio: ratio(row) })}</span>
                  <Show when={explainLimits() && row.balance}>{(value) => (
                    <span class="usage-breakdown">{t("billing.quota.remainingRuns", {
                      count: formatBillingNumber(value().remaining),
                    })}</span>
                  )}</Show>
                </div>
              )}</For>
            </div>
          </Show>
          <Show when={capacities().length}>
            <dl class="usage-capacities">
              <For each={capacities()}>{(row) => (
                <div data-quota-metric={row.key}>
                  <dt>{t(row.labelKey)}</dt>
                  <dd>{ratio(row)}</dd>
                </div>
              )}</For>
            </dl>
          </Show>
          <Show when={durationLabel()}>{(duration) => (
            <div class="usage-duration" data-quota-metric="maxDuration">
              <span>{t("billing.quota.maxDuration")}</span>
              <strong>{duration()}</strong>
            </div>
          )}</Show>
        </section>
      </Show>

      <Show when={!props.workspaceId && usageUnsupported()}>
        <p class="usage-note" role="status">{t("billing.usage.unsupported")}</p>
      </Show>
      <Show when={(!props.workspaceId || !forbidden()) && !usageUnsupported()}>
        <section class="acct-list-section acct-usage-history" aria-label={t("billing.usage.title")}>
          <div class="tg-settings-section-head acct-usage-heading">
            <h2 class="acct-list-title">{t("billing.usage.title")}</h2>
            <Show when={showClouds() && usageRows().length > 3}>
              <button type="button" class="acct-quota-compact-link acct-usage-jump" aria-controls="cloud-usage"
                aria-label={t("billing.providerUsage.title")}
                onClick={() => {
                  cloudHeading?.focus({ preventScroll: true });
                  cloudHeading?.scrollIntoView({ block: "start", behavior: "instant" });
                }}>
                {t("billing.usage.jump")} <ArrowDown size={16} aria-hidden="true" />
              </button>
            </Show>
          </div>
          <Switch>
            <Match when={usageError()}>
              {(message) => (
                <Toast tone="error">
                  {t("billing.usage.error", { message: message() })}
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    busy={usageLoading()}
                    onClick={() => void loadUsage("history")}
                  >
                    {t("common.retry")}
                  </Button>
                </Toast>
              )}
            </Match>
            <Match when={!usageLoaded()}>
              <Skeleton variant="card" count={2} />
            </Match>
            <Match when={usageRows().length === 0}>
              <div class="usage-check">
                <p class="usage-note">{t("billing.usage.empty")}</p>
                <Button variant="secondary" size="sm" href="/new">
                  {t("apps.browse")}
                </Button>
              </div>
            </Match>
            <Match when>
              <div class="usage-view" role="group" aria-label={t("billing.usage.display")}>
                <button type="button" aria-pressed={!byApp()} onClick={() => setByApp(false)}>
                  {t(historyOrder() === "created_desc" ? "billing.usage.latest" : "billing.usage.chronological")}
                </button>
                <button type="button" aria-pressed={byApp()} onClick={() => setByApp(true)}>
                  {t("billing.usage.byApp")}
                </button>
              </div>
              {/* The subtotal covers only rated rows in the pages read so far.
                  Keep both the price and its scope together in either view. */}
              <div class="usage-recap usage-note" aria-live="polite" aria-atomic="true">
                <Show when={recordCount()}>{count => (
                  <span class="usage-coverage">
                    <Show when={recordDates()}>{dates => <span class="usage-dates">{dates()}</span>}</Show>
                    {" "}<span>{count()}</span>
                  </span>
                )}</Show>
                <Show when={loadedEstimate()} fallback={
                  <span>{t(hasPrice() ? "billing.usage.noSubtotal" : "billing.usage.nonePriced")}</span>
                }>{(value) => (
                  <strong>{t("billing.usage.estimate")} {formatUsdMicros(value().micros)}</strong>
                )}</Show>
              </div>
              <Show when={appNames.retryable()}>
                <div class="usage-name-retry">
                  <span role="status" class="usage-note">{t("billing.usage.namesUnavailable")}</span>
                  <button
                    type="button"
                    class="acct-quota-compact-link"
                    aria-busy={appNames.loading() ? "true" : undefined}
                    aria-disabled={appNames.loading() ? "true" : undefined}
                    onClick={event => void retryNames(event.currentTarget)}
                  >
                    {t(appNames.loading() ? "common.loading" : "billing.usage.retryNames")}
                  </button>
                </div>
              </Show>
              <Show when={byApp()} fallback={<Events rows={usageRows()} />}>
                <UsageByApp />
              </Show>
              <Show when={usageCursor()}>
                <Show when={moreFailed()}>
                  <p class="muted" role="alert">{t("common.fetchFailedGeneric")}</p>
                </Show>
                <button
                  type="button"
                  class="tg-btn tg-btn-secondary"
                  aria-disabled={usageLoading() ? "true" : undefined}
                  aria-busy={usageRead() === "more" ? "true" : undefined}
                  onClick={event => void loadMore(event.currentTarget, event.detail === 0)}
                >
                  {usageRead() === "more" ? t("common.loading") : moreFailed() ? t("common.retry") : t("billing.usage.more")}
                </button>
              </Show>
              <Show when={reachedEnd()}>
                <p class="usage-note usage-end" role="status" tabindex="-1">
                  {t("billing.usage.end", { records: countLabel(usageRows().length) })}
                </p>
              </Show>
            </Match>
          </Switch>
        </section>
      </Show>
      <Show when={showClouds()}>
        <section class="acct-list-section usage-clouds" aria-labelledby="cloud-usage" data-testid="provider-usage-section">
          <div class="tg-settings-section-head">
            <h2 id="cloud-usage" ref={cloudHeading} tabindex="-1" class="acct-list-title">
              {t("billing.providerUsage.title")}
            </h2>
            <A class="acct-quota-compact-link" href="/connections">
              {t("billing.providerUsage.openConnections")}
            </A>
          </div>
          <Show when={providerList() === "ready"} fallback={
            <>
              <p class="usage-note" role="alert">{t("billing.providerUsage.failed")}</p>
              <Button type="button" variant="secondary" size="sm" busy={providerList() === "retrying"}
                onClick={event => void loadProviderRows(event.currentTarget)}>
                {providerList() === "retrying" ? t("common.loading") : t("common.retry")}
              </Button>
            </>
          }>
            <Show when={providerRows().length > 0}>
              <p class="usage-note usage-cloud-hint">{t("billing.providerUsage.subtitle")}</p>
              <ul class="acct-list">
                <For each={providerRows()}>{connection => <CloudUsageRow connection={connection} />}</For>
              </ul>
            </Show>
            <Show when={!providerRows().length}>
              <p class="usage-note" role="status">
                {t(nextCloudCount() ? "billing.providerUsage.moreAvailable" : "billing.providerUsage.empty")}
              </p>
            </Show>
            <Show when={nextCloudCount()}>
              <button type="button" class="tg-btn tg-btn-secondary"
                onClick={event => moreClouds(event.currentTarget, event.detail === 0)}>
                {nextCloudCount() === 1 ? t("billing.providerUsage.moreOne") :
                  t("billing.providerUsage.more", { count: formatBillingNumber(nextCloudCount()) })}
              </button>
            </Show>
          </Show>
        </section>
      </Show>
    </div>
  );
}

const CONTRIBUTION_RESIZE_KIND =
  "takosumi.platform-contribution-resize@v1" as const;

function InlinePlatformContribution(props: {
  readonly contribution: PlatformContribution;
  readonly workspaceId: string;
}) {
  let frame!: HTMLIFrameElement;
  const [height, setHeight] = createSignal(620);
  const label = () =>
    platformContributionLabel(props.contribution, intlLocale());
  const description = () =>
    platformContributionDescription(props.contribution, intlLocale());

  onMount(() => {
    const resize = (event: MessageEvent<unknown>) => {
      if (
        event.origin !== window.location.origin ||
        event.source !== frame.contentWindow ||
        !isContributionResizeMessage(event.data) ||
        event.data.id !== props.contribution.id
      ) {
        return;
      }
      setHeight(Math.max(320, Math.min(1_600, Math.ceil(event.data.height))));
    };
    window.addEventListener("message", resize);
    onCleanup(() => window.removeEventListener("message", resize));
  });

  return (
    <section class="platform-contribution-inline" aria-label={label()}>
      <div class="platform-contribution-heading">
        <h2>{label()}</h2>
        <Show when={description()}>{(text) => <p>{text()}</p>}</Show>
      </div>
      <iframe
        ref={frame}
        class="platform-contribution-frame"
        src={platformContributionHref(
          props.contribution,
          props.workspaceId,
          true,
        )}
        title={label()}
        style={{ height: `${height()}px` }}
      />
    </section>
  );
}

function platformContributionHref(
  contribution: PlatformContribution,
  workspaceId: string,
  embedded = false,
): string {
  const query = new URLSearchParams({ workspaceId });
  if (embedded) query.set("embed", "1");
  if (!embedded && isHostedBillingLink(contribution) && isKnownSharedAuthRoutePresent()) {
    query.set("lang", locale());
  }
  return `${contribution.href}?${query.toString()}`;
}

function isHostedBillingLink(contribution: PlatformContribution): boolean {
  return contribution.id === "hosted-workspace-billing" &&
    contribution.href === "/api/v1/billing" && contribution.presentation === "link";
}

function isContributionResizeMessage(value: unknown): value is {
  readonly kind: typeof CONTRIBUTION_RESIZE_KIND;
  readonly id: string;
  readonly height: number;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.kind === CONTRIBUTION_RESIZE_KIND &&
    typeof record.id === "string" &&
    typeof record.height === "number" &&
    Number.isFinite(record.height)
  );
}

/**
 * Usage kinds arrive as snake_case backend tokens (`runner_minute`). The label
 * keys now match those tokens exactly; an unrecognized kind falls back to the
 * neutral "unknown" word rather than leaking the raw enum, matching the
 * contract stated in lib/labels.ts.
 */
function usageKindLabel(kind: string): string {
  const key = `billing.usage.kind.${kind}` as MessageKey;
  const translated = t(key);
  return translated === key ? t("common.unknown") : translated;
}

function usageQuantity(event: UsageEvent): string {
  const value = { quantity: formatBillingNumber(event.quantity) };
  if (event.kind === "runner_minute") return t("billing.usage.minutes", value);
  if (event.kind === "operation") return t("billing.usage.operations", value);
  return t("billing.usage.quantityLine", value);
}

function cloudConnectionLabel(connection: ProviderConnection): string {
  return (
    connection.displayName?.trim() ||
    readableProviderSourceLabel(connection.providerSource) ||
    readableProviderSourceLabel(connection.provider) ||
    connection.id
  );
}
