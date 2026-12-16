/**
 * Connected cloud live usage section on /account/usage.
 *
 * Loaded lazily by BillingTab so cold /account/usage avoids pulling
 * ConnectionUsageBlock, connection-usage-summary, control-api-connections,
 * visible-usage, and ConnectionUsageBlock.css in its static route entry.
 * ConnectionUsageBlock itself is also lazy-loaded here so 0-connection visits
 * never fetch ConnectionUsageBlock or ConnectionUsageBlock.css.
 */
import "./billing-cloud-usage.css";
import {
  batch,
  createMemo,
  createSignal,
  ErrorBoundary,
  For,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from "solid-js";
import { A } from "@solidjs/router";
import { createVisibleUsageObserver } from "../connections/visible-usage.ts";
import { budgetUsagePercent, formatBillingNumber } from "../../../lib/billing-format.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../../../lib/chunk-reload.ts";
import { ControlApiError, ControlReadTransportError } from "../../../lib/control-api-core.ts";
import {
  getConnectionUsage,
  listProviderConnections,
  type ConnectionUsageSummary,
  type ProviderConnection,
} from "../../../lib/control-api-connections-read.ts";
import { createOfflineState, OfflineRouteError } from "../../../lib/offline.ts";
import { readableProviderSourceLabel } from "../../../lib/provider-labels.ts";
import { failedRouteModule, routeModule } from "../../../lib/route-module.ts";
import { SharedAuthSessionPreflightError } from "../../../lib/shared-auth-session-preflight.ts";
import { restoreListFocus } from "../../../lib/list-return.ts";
import { formatDateTime, t } from "../../../i18n/index.ts";
import { Button } from "../../../components/ui/index.ts";

const ConnectionUsageBlock = lazy(
  routeModule(() => import("../connections/ConnectionUsageBlock.tsx")),
);

const preloadUsageBlock = (): Promise<unknown> => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return Promise.resolve();
  }
  return ConnectionUsageBlock.preload().catch(() => {});
};

const CLOUD_PAGE_SIZE = 12;
const MAX_INITIAL_VISIBLE_COALESCE = 6;
const INITIAL_COALESCE_CAP_MS = 350;

function temporaryReadFailure(error: unknown): boolean {
  return error instanceof ControlReadTransportError || (error instanceof ControlApiError &&
    ((error.status === 0 && error.code === "request_timeout") ||
      error.status === 408 || error.status === 429 || error.status >= 500));
}

export function cloudConnectionLabel(connection: ProviderConnection): string {
  return (
    connection.displayName?.trim() ||
    readableProviderSourceLabel(connection.providerSource) ||
    readableProviderSourceLabel(connection.provider) ||
    connection.id
  );
}

export function summaryHasUsageBar(usage: ConnectionUsageSummary | undefined): boolean {
  if (!usage || usage.status !== "available") return false;
  if (usage.budgets?.some((budget) => budgetUsagePercent(budget) !== undefined)) {
    return true;
  }
  return Boolean(
    usage.quotas?.some(
      (item) =>
        Number.isFinite(item.limit) &&
        item.limit > 0 &&
        Number.isFinite(item.used),
    ),
  );
}

export interface BillingCloudUsageSectionProps {
  readonly workspaceId?: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly getAnchorBottom?: () => number | undefined;
  readonly onHeadingRef?: (heading: HTMLHeadingElement | undefined) => void;
  readonly onVisibilityChange?: (visible: boolean) => void;
  readonly onInitialSettled?: () => void;
}

export default function BillingCloudUsageSection(props: BillingCloudUsageSectionProps) {
  const [providerRows, setProviderRows] = createSignal<readonly ProviderConnection[]>([]);
  const [otherProviders, setOtherProviders] = createSignal<readonly ProviderConnection[]>([]);
  const [providerList, setProviderList] = createSignal<"hidden" | "ready" | "failed" | "retrying">("hidden");
  const [usageById, setUsageById] = createSignal<Readonly<Record<string, ConnectionUsageSummary | undefined>>>({});
  const [readingById, setReadingById] = createSignal<Readonly<Record<string, boolean>>>({});
  const nextCloudCount = () => Math.min(CLOUD_PAGE_SIZE, otherProviders().length);
  const hasUsageBars = createMemo(() =>
    providerRows().some((connection) => summaryHasUsageBar(usageById()[connection.id])),
  );
  const observeUsage = createVisibleUsageObserver();
  const inflightUsageReads = new Map<string, Promise<ConnectionUsageSummary>>();
  let cloudHeading: HTMLHeadingElement | undefined;
  let disposed = false;
  let initialSettled = false;
  let activeCapTimer: ReturnType<typeof setTimeout> | undefined;
  let activeCapAbort: (() => void) | undefined;

  const markInitialSettled = () => {
    if (initialSettled) return;
    initialSettled = true;
    props.onInitialSettled?.();
  };

  onCleanup(() => {
    disposed = true;
    if (activeCapTimer !== undefined) {
      clearTimeout(activeCapTimer);
      activeCapTimer = undefined;
    }
    if (activeCapAbort) {
      props.signal.removeEventListener("abort", activeCapAbort);
      activeCapAbort = undefined;
    }
    props.onHeadingRef?.(undefined);
    props.onVisibilityChange?.(false);
    markInitialSettled();
  });

  const setRowReading = (id: string, busy: boolean) => {
    setReadingById((prev) => {
      if (Boolean(prev[id]) === busy) return prev;
      const next = { ...prev };
      if (busy) next[id] = true;
      else delete next[id];
      return next;
    });
  };

  const fetchConnectionUsage = (connection: ProviderConnection): Promise<ConnectionUsageSummary> => {
    const existing = inflightUsageReads.get(connection.id);
    if (existing) return existing;
    setRowReading(connection.id, true);
    const request = getConnectionUsage(connection.id, {
      signal: props.signal,
      isCurrent: props.isCurrent,
    })
      .catch((): ConnectionUsageSummary => ({ status: "unavailable" }))
      .finally(() => {
        if (inflightUsageReads.get(connection.id) === request) {
          inflightUsageReads.delete(connection.id);
        }
      });
    inflightUsageReads.set(connection.id, request);
    return request;
  };

  const loadProviderRows = async (retry?: HTMLButtonElement) => {
    if (!props.isCurrent() || providerList() === "retrying") return;
    if (retry) setProviderList("retrying");
    try {
      const connections = await listProviderConnections(props.workspaceId, {
        signal: props.signal,
        isCurrent: props.isCurrent,
        // Only the canonical list supports the server-confirmed read.
        // Usage requests and an explicit retry keep their normal preflight.
        reuseRecentSharedAuthProbe: !retry,
      });
      if (disposed || !props.isCurrent()) return;
      const owned = connections.filter((row) => row.scope !== "operator" && row.status === "verified");
      const initialBatch = owned.slice(0, CLOUD_PAGE_SIZE);
      const remaining = owned.slice(CLOUD_PAGE_SIZE);
      // Only fetch ConnectionUsageBlock (+ ConnectionUsageBlock.css) once at
      // least one eligible verified connection exists so 0-connection visits
      // never download it.
      const usageBlockReady = owned.length > 0 ? preloadUsageBlock() : undefined;

      // When the cloud section will paint inside or near the initial viewport,
      // coalesce the visible usage reads briefly before mounting ul.acct-list so
      // rows and the bar legend appear settled at final height without shifting
      // sibling rows or the footer one-by-one. Off-screen lists stay lazy via
      // IntersectionObserver (zero eager /usage reads).
      const anchorBottom = !retry ? props.getAnchorBottom?.() : undefined;
      const inInitialViewport =
        !retry &&
        initialBatch.length > 0 &&
        typeof window !== "undefined" &&
        anchorBottom !== undefined &&
        anchorBottom < window.innerHeight + 80;

      if (inInitialViewport) {
        const coalesceBatch = initialBatch.slice(0, MAX_INITIAL_VISIBLE_COALESCE);
        const settledResults = new Map<string, ConnectionUsageSummary>();
        let capTimer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        let settledBeforeCommit = false;
        const allReads = Promise.all([
          ...coalesceBatch.map(async (connection) => {
            const result = await fetchConnectionUsage(connection);
            if (disposed || !props.isCurrent()) return;
            if (!settledBeforeCommit) {
              settledResults.set(connection.id, result);
              return;
            }
            // A slow provider finished after the coalesce cap already mounted
            // the row; commit its result in place without re-requesting it.
            batch(() => {
              setRowReading(connection.id, false);
              if (result.status === "unsupported") {
                setProviderRows((rows) => rows.filter((item) => item !== connection));
              } else {
                setUsageById((prev) => ({ ...prev, [connection.id]: result }));
              }
            });
          }),
          usageBlockReady,
        ]);
        const capPromise = new Promise<void>((resolve) => {
          onAbort = () => {
            if (capTimer !== undefined) {
              clearTimeout(capTimer);
              capTimer = undefined;
              activeCapTimer = undefined;
            }
            resolve();
          };
          activeCapAbort = onAbort;
          capTimer = setTimeout(() => {
            capTimer = undefined;
            activeCapTimer = undefined;
            if (onAbort) props.signal.removeEventListener("abort", onAbort);
            if (activeCapAbort === onAbort) activeCapAbort = undefined;
            resolve();
          }, INITIAL_COALESCE_CAP_MS);
          activeCapTimer = capTimer;
          props.signal.addEventListener("abort", onAbort, { once: true });
          if (props.signal.aborted) onAbort();
        });
        await Promise.race([allReads, capPromise]);
        if (capTimer !== undefined) {
          clearTimeout(capTimer);
          capTimer = undefined;
          activeCapTimer = undefined;
        }
        if (onAbort) {
          props.signal.removeEventListener("abort", onAbort);
          if (activeCapAbort === onAbort) activeCapAbort = undefined;
        }
        settledBeforeCommit = true;
        if (disposed || !props.isCurrent()) return;

        const filteredInitial = initialBatch.filter(
          (connection) => settledResults.get(connection.id)?.status !== "unsupported",
        );
        const nextUsage: Record<string, ConnectionUsageSummary | undefined> = {};
        const nextReading: Record<string, boolean> = {};
        for (const connection of filteredInitial) {
          const settled = settledResults.get(connection.id);
          if (settled) {
            nextUsage[connection.id] = settled;
          } else if (inflightUsageReads.has(connection.id)) {
            nextReading[connection.id] = true;
          }
        }
        const nextState = filteredInitial.length || remaining.length ? "ready" : "hidden";
        batch(() => {
          setUsageById(nextUsage);
          setReadingById(nextReading);
          setProviderRows(filteredInitial);
          setOtherProviders(remaining);
          setProviderList(nextState);
        });
        props.onVisibilityChange?.(nextState !== "hidden");
        markInitialSettled();
        return;
      }

      // Removing an unsupported row must not initiate a new read. The next
      // batch is an explicit choice, even if every row above was unsupported.
      const nextState = owned.length || retry ? "ready" : "hidden";
      batch(() => {
        if (retry) {
          setUsageById({});
          setReadingById({});
        }
        setProviderRows(initialBatch);
        setOtherProviders(remaining);
        if (retry && document.activeElement === retry) cloudHeading?.focus({ preventScroll: true });
        setProviderList(nextState);
      });
      props.onVisibilityChange?.(nextState !== "hidden");
      markInitialSettled();
    } catch (error) {
      // Connection discovery still reports an interrupted fetch as TypeError.
      // Retry only this optional list, with no cached connections to reveal.
      if (disposed || !props.isCurrent()) return;
      const retryable = error instanceof TypeError || temporaryReadFailure(error) ||
        (error instanceof SharedAuthSessionPreflightError && error.status === 503);
      const nextState = retryable ? "failed" : "hidden";
      setProviderList(nextState);
      props.onVisibilityChange?.(nextState !== "hidden");
      markInitialSettled();
    }
  };

  function moreClouds(button: HTMLButtonElement, keyboard: boolean) {
    if (!props.isCurrent() || !nextCloudCount()) return;
    const section = button.closest("section");
    const index = providerRows().length;
    const moveFocus = keyboard && document.activeElement === button;
    const more = otherProviders();
    setProviderRows((rows) => [...rows, ...more.slice(0, CLOUD_PAGE_SIZE)]);
    setOtherProviders(more.slice(CLOUD_PAGE_SIZE));
    const first = section?.querySelectorAll<HTMLElement>(".acct-row-title strong")[index];
    if (first && moveFocus) restoreListFocus(first);
  }

  function CloudUsageRow(row: { readonly connection: ProviderConnection }) {
    const usage = () => usageById()[row.connection.id];
    const reading = () => Boolean(readingById()[row.connection.id]);
    let name: HTMLElement | undefined;
    let removed = false;
    onCleanup(() => { removed = true; });

    const read = async (retry?: HTMLButtonElement) => {
      if (removed || !props.isCurrent()) return;
      if (!retry && (usage() !== undefined || inflightUsageReads.has(row.connection.id))) return;
      if (reading()) return;
      const result = await fetchConnectionUsage(row.connection);
      if (removed || disposed || !props.isCurrent()) return;
      const restore = retry && document.activeElement === retry;
      if (result.status === "unsupported") {
        if (restore || document.activeElement === name) {
          const next = name?.closest("li")?.nextElementSibling?.querySelector<HTMLElement>(".acct-row-title strong");
          (next ?? cloudHeading)?.focus({ preventScroll: true });
        }
        batch(() => {
          setRowReading(row.connection.id, false);
          setProviderRows((rows) => rows.filter((item) => item !== row.connection));
        });
        return;
      }
      if (restore && result.status === "available") name?.focus({ preventScroll: true });
      batch(() => {
        setUsageById((prev) => ({ ...prev, [row.connection.id]: result }));
        setRowReading(row.connection.id, false);
      });
    };

    return (
      <li
        class="acct-row tg-card"
        aria-busy={reading() ? "true" : undefined}
        ref={(element) => observeUsage(element, () => void read())}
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
            {(summary) => (
              <ErrorBoundary fallback={(error, retry) => (
                <UsageBlockLoadError error={error} retry={retry} />
              )}>
                <Suspense fallback={<span class="muted">{t("common.loading")}</span>}>
                  <ConnectionUsageBlock usage={summary()} timestampInHeading />
                </Suspense>
              </ErrorBoundary>
            )}
          </Show>
          <Show when={usage()?.status === "unavailable"}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              busy={reading()}
              onClick={(event) => void read(event.currentTarget)}
            >
              {reading() ? t("common.loading") : t("conn.usage.retry")}
            </Button>
          </Show>
        </div>
      </li>
    );
  }

  onMount(() => void loadProviderRows());

  return (
    <Show when={providerList() !== "hidden"}>
      <section class="acct-list-section usage-clouds" aria-labelledby="cloud-usage" data-testid="provider-usage-section">
        <div class="tg-settings-section-head">
          <h2
            id="cloud-usage"
            ref={(el) => {
              cloudHeading = el;
              props.onHeadingRef?.(el);
            }}
            tabindex="-1"
            class="acct-list-title"
          >
            {t("billing.providerUsage.title")}
          </h2>
          <A class="acct-quota-compact-link" href="/connections">
            {t("billing.providerUsage.openConnections")}
          </A>
        </div>
        <Show
          when={providerList() === "ready"}
          fallback={
            <>
              <p class="usage-note" role="alert">{t("billing.providerUsage.failed")}</p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                busy={providerList() === "retrying"}
                onClick={(event) => void loadProviderRows(event.currentTarget)}
              >
                {providerList() === "retrying" ? t("common.loading") : t("common.retry")}
              </Button>
            </>
          }
        >
          <Show when={providerRows().length > 0}>
            <Show when={hasUsageBars()}>
              <p class="usage-note usage-cloud-hint">{t("billing.providerUsage.subtitle")}</p>
            </Show>
            <ul class="acct-list">
              <For each={providerRows()}>{(connection) => <CloudUsageRow connection={connection} />}</For>
            </ul>
          </Show>
          <Show when={!providerRows().length}>
            <p class="usage-note" role="status">
              {t(nextCloudCount() ? "billing.providerUsage.moreAvailable" : "billing.providerUsage.empty")}
            </p>
          </Show>
          <Show when={nextCloudCount()}>
            <button
              type="button"
              class="tg-btn tg-btn-secondary"
              onClick={(event) => moreClouds(event.currentTarget, event.detail === 0)}
            >
              {nextCloudCount() === 1
                ? t("billing.providerUsage.moreOne")
                : t("billing.providerUsage.more", { count: formatBillingNumber(nextCloudCount()) })}
            </button>
          </Show>
        </Show>
      </section>
    </Show>
  );
}

/** Isolates chunk/offline load errors for a connection's usage readout without failing the page. */
function UsageBlockLoadError(props: {
  readonly error: unknown;
  readonly retry: () => void;
}) {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset = !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  if (!unrequested && !staleAsset) throw props.error;
  if (!unrequested) console.error("[dashboard] Connection usage block error", props.error);
  const offline = createOfflineState();
  onCleanup(() => {
    if (!unrequested) cancelDashboardRecovery(props.error);
  });
  return (
    <div class="acct-row-actions" role="alert" data-testid="billing-usage-block-error">
      <span class="muted">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")}
      </span>
      <Show when={!staleAsset}>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={unrequested && offline()}
          onClick={() => {
            if (unrequested && offline()) return;
            props.retry();
          }}
        >
          {t("errorBoundary.tryAgain")}
        </Button>
      </Show>
      <Show when={!unrequested}>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          busy={checkingDashboardAsset(props.error)}
          disabled={offline()}
          onClick={() => {
            if (!offline()) reloadDashboard(props.error);
          }}
        >
          {t("errorBoundary.reload")}
        </Button>
      </Show>
    </div>
  );
}
