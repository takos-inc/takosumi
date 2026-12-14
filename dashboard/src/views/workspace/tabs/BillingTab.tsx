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
import "../../../styles/wave-b.css";
import {
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { A } from "@solidjs/router";
import { ArrowDown, ExternalLink } from "lucide-solid";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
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
import { providerConnectionDisplayName } from "../../../lib/provider-connections.ts";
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
import { isKnownSharedAuthRoutePresent } from "../../../lib/shared-auth-session-preflight.ts";
import { currentSessionCheck, readSession } from "../../account/lib/session.ts";
import { listWorkspacesCached } from "../../../lib/workspace-list.ts";
import { createServiceNames } from "../../../lib/service-names.ts";
import { intlLocale, locale, type MessageKey, t } from "../../../i18n/index.ts";
import {
  Button,
  Card,
  CardHeader,
  CardSection,
  Skeleton,
  Toast,
} from "../../../components/ui/index.ts";
import { friendlyError } from "../../../lib/error-copy.ts";
import CommercialBillingPanel from "../../../components/billing/CommercialBillingPanel.tsx";
import RelativeTime from "../../account/components/RelativeTime.tsx";
import {
  runQuotaDisplayRows,
  runQuotaMaxDurationMinutes,
} from "../../account/lib/run-quota.ts";

/** What Takosumi did with legacy workspace usage, by billing mode. */
const MODE_KEY: Record<string, MessageKey> = {
  disabled: "billing.mode.disabled",
  showback: "billing.mode.showback",
};
const USAGE_PAGE_SIZE = 25;

export default function BillingTab(props: { readonly workspaceId?: string }) {
  const [billing, { refetch }] = createResource(
    () => props.workspaceId ?? null,
    (workspaceId) => workspaceId ? getWorkspaceBilling(workspaceId) : undefined,
  );
  const [contributions] = createResource(loadPlatformContributions);
  const appNames = createServiceNames(() => props.workspaceId);
  const [usageRows, setUsageRows] = createSignal<readonly UsageEvent[]>([]);
  const [usageCursor, setUsageCursor] = createSignal<string | undefined>();
  const [runQuota, setRunQuota] = createSignal<RunQuotaUsageSummary | undefined>();
  const [usageLoading, setUsageLoading] = createSignal(false);
  const [usageLoaded, setUsageLoaded] = createSignal(false);
  const [usageError, setUsageError] = createSignal<string | undefined>();
  const [usageUnsupported, setUsageUnsupported] = createSignal(false);
  const [moreFailed, setMoreFailed] = createSignal(false);
  const [historySettled, setHistorySettled] = createSignal(false);
  const [providerRows, setProviderRows] = createSignal<readonly ProviderConnection[]>([]);
  const [hasOwnedConnections, setHasOwnedConnections] = createSignal(false);
  const showClouds = () => historySettled() && hasOwnedConnections();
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
  const [billingWorkspace] = createResource(
    () => props.workspaceId || (commercialBillingEnabled() ? "personal" : null),
    async (scope) => {
      if (scope !== "personal") return scope;
      const session = readSession();
      if (!session) return undefined;
      const stillCurrent = currentSessionCheck();
      const identities = new Set([session.subject, session.primaryAccountId]);
      const workspaces = await listWorkspacesCached();
      if (!stillCurrent()) return undefined;
      const owned = workspaces.filter((workspace) =>
        workspace.type === "personal" && identities.has(workspace.ownerUserId) && !workspace.archivedAt);
      return owned.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0]?.id;
    },
  );

  const sessionIsCurrent = currentSessionCheck();
  const workspaceId = props.workspaceId;
  const isCurrent = () => !workspaceReadOwner.signal.aborted && sessionIsCurrent() && props.workspaceId === workspaceId;

  const loadUsage = async (append: boolean) => {
    if (usageLoading() || !isCurrent()) return;
    setUsageLoading(true);
    setUsageError(undefined);
    setUsageUnsupported(false);
    try {
      const options = {
        signal: workspaceReadOwner.signal,
        limit: USAGE_PAGE_SIZE,
        ...(append && usageCursor() ? { cursor: usageCursor() } : {}),
      };
      const page = props.workspaceId
        ? await listWorkspaceUsagePage(props.workspaceId, options)
        : await listPersonalUsagePage(undefined, options);
      if (!isCurrent()) return;
      setMoreFailed(false);
      setUsageRows((rows) =>
        append ? [...rows, ...page.usageEvents] : page.usageEvents,
      );
      setUsageCursor(page.nextCursor);
      if (page.runQuota !== undefined || !append) {
        setRunQuota(page.runQuota);
      }
      setUsageLoaded(true);
    } catch (error) {
      if (!isCurrent()) return;
      // A temporary failure on page N need not discard pages 1..N-1.
      // A refused read still takes the normal failure path.
      if (append && (error instanceof ControlReadTransportError || (error instanceof ControlApiError &&
        (error.status === 408 || error.status === 429 || error.status >= 500)))) {
        setMoreFailed(true);
        return;
      }
      setMoreFailed(false);
      setUsageRows([]);
      setUsageCursor(undefined);
      setRunQuota(undefined);
      if (error instanceof ControlApiError && error.status === 404) setUsageUnsupported(true);
      else setUsageError(friendlyError(error, t).message);
    } finally {
      if (isCurrent()) {
        setUsageLoading(false);
        setHistorySettled(true);
      }
    }
  };
  const loadProviderRows = async () => {
    try {
      const connections = await listProviderConnections(workspaceId, {
        signal: workspaceReadOwner.signal,
        isCurrent,
      });
      if (!isCurrent()) return;
      const owned = connections.filter(row => row.scope !== "operator" && row.status === "verified");
      setProviderRows(owned.slice(0, 12));
      setHasOwnedConnections(owned.length > 0);
    } catch {
      // Optional connection discovery cannot block the person's history.
    }
  };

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
        if (restore) cloudHeading?.focus({ preventScroll: true });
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
        aria-busy={reading()}
        ref={element => observeUsage(element, () => void read())}
      >
        <div class="acct-row-main">
          <div class="acct-row-title">
            <strong ref={name} tabindex="-1">
              {providerConnectionDisplayName(row.connection) || readableProviderSourceLabel(row.connection.providerSource)}
            </strong>
          </div>
          <Show when={usage()} fallback={<span class="muted">{t("common.loading")}</span>}>
            {(summary) => <ConnectionUsageBlock usage={summary()} />}
          </Show>
          <Show when={usage()?.status === "unavailable"}>
            <Button type="button" variant="secondary" size="sm" aria-disabled={reading()}
              onClick={event => void read(event.currentTarget)}>
              {reading() ? t("common.loading") : t("conn.usage.retry")}
            </Button>
          </Show>
        </div>
      </li>
    );
  }
  // Start the history now. Optional live summaries can follow independently.
  onMount(() => void loadUsage(false));
  onMount(() => void loadProviderRows());

  const amount = (event: UsageEvent) =>
    event.ratingStatus === "rated"
      ? formatUsdMicros(usageUsdMicros(event))
      : t("billing.usage.amountUnknown");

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
        <Toast tone="error">{friendlyError(billingWorkspace.error, t).message}</Toast>
      </Show>
      <For each={billingContributions()}>
        {(contribution) => {
          const label = () =>
            platformContributionLabel(contribution, intlLocale());
          const description = () =>
            platformContributionDescription(contribution, intlLocale());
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
                    <CommercialBillingPanel
                      basePath={contribution.href}
                      workspaceId={workspaceId}
                      title={label()}
                      description={description()}
                    />
                  </Match>
                  <Match when={contribution.presentation === "inline-frame"}>
                    <InlinePlatformContribution
                      contribution={contribution}
                      workspaceId={workspaceId}
                    />
                  </Match>
                  <Match when>
                    <Card>
                      <Show when={!accountHostedLink()}>
                        <CardHeader title={label()} subtitle={description()} />
                      </Show>
                      <Show when={accountHostedLink() && description()}>
                        {(details) => <p class="tg-card-subtitle">{details()}</p>}
                      </Show>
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

      <Show
        when={
          runQuotaDisplayRows(runQuota()).length > 0 ||
          runQuotaMaxDurationMinutes(runQuota()) !== undefined
        }
      >
        <Card class="acct-usage-quota">
          <CardHeader title={t("billing.quota.title")} />
          <CardSection>
            <ul class="acct-list" data-testid="run-quota-summary">
              <For each={runQuotaDisplayRows(runQuota())}>
                {(row) => (
                  <li class="acct-row" data-quota-metric={row.key}>
                    <span>{t(row.labelKey)}</span>
                    <strong>
                      {t(row.ratioKey, {
                        used: row.used,
                        limit: row.limit,
                      })}
                    </strong>
                  </li>
                )}
              </For>
              <Show when={runQuotaMaxDurationMinutes(runQuota())}>
                {(minutes) => (
                  <li class="acct-row" data-quota-metric="maxDuration">
                    <span>{t("billing.quota.maxDuration")}</span>
                    <strong>
                      {t("billing.quota.durationMinutes", {
                        minutes: minutes(),
                      })}
                    </strong>
                  </li>
                )}
              </Show>
            </ul>
          </CardSection>
        </Card>
      </Show>

      <Show when={(!props.workspaceId || !forbidden()) && !usageUnsupported()}>
        <section class="acct-list-section acct-usage-history" aria-label={t("billing.usage.title")}>
          <div class="tg-settings-section-head acct-usage-heading">
            <h2 class="acct-list-title">{t("billing.usage.title")}</h2>
            <Show when={showClouds() && usageRows().length > 3}>
              <button type="button" class="acct-quota-compact-link acct-usage-jump" aria-controls="cloud-usage"
                onClick={() => {
                  cloudHeading?.focus({ preventScroll: true });
                  cloudHeading?.scrollIntoView({ block: "start", behavior: "instant" });
                }}>
                {t("billing.providerUsage.title")} <ArrowDown size={16} aria-hidden="true" />
              </button>
            </Show>
          </div>
          <p class="muted">{t("billing.usage.subtitle")}</p>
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
                    onClick={() => void loadUsage(false)}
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
              <p class="muted">{t("billing.usage.empty")}</p>
            </Match>
            <Match when>
              <ul class="acct-list">
                <For each={usageRows()}>
                  {(event) => (
                    <li class="acct-row tg-card">
                      <div class="acct-row-main">
                        <div class="acct-row-title">
                          <strong>{usageKindLabel(event.kind)}</strong>
                          <Show when={event.capsuleId}>
                            {(capsuleId) => (
                              <span class="muted">
                                {appNames().get(capsuleId()) ??
                                  t("billing.usage.removedApp")}
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="acct-row-meta">
                          <RelativeTime iso={event.createdAt} />
                          <span>
                            {usageQuantity(event)}
                          </span>
                        </div>
                      </div>
                      <div class="acct-row-amount">{amount(event)}</div>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={usageCursor()}>
                <Show when={moreFailed()}>
                  <p class="muted" role="alert">{t("common.fetchFailedGeneric")}</p>
                </Show>
                <Button
                  variant="secondary"
                  busy={usageLoading()}
                  onClick={() => void loadUsage(true)}
                >
                  {moreFailed() ? t("common.retry") : t("billing.usage.more")}
                </Button>
              </Show>
            </Match>
          </Switch>
        </section>
      </Show>
      <Show when={showClouds()}>
        <section class="acct-list-section" aria-labelledby="cloud-usage" data-testid="provider-usage-section">
          <div class="tg-settings-section-head">
            <h2 id="cloud-usage" ref={cloudHeading} tabindex="-1" class="acct-list-title">
              {t("billing.providerUsage.title")}
            </h2>
            <A class="acct-quota-compact-link" href="/connections">
              {t("billing.providerUsage.openConnections")}
            </A>
          </div>
          <p class="muted">{t("billing.providerUsage.subtitle")}</p>
          <Show when={providerRows().length > 0} fallback={<p class="muted">{t("billing.providerUsage.empty")}</p>}>
            <ul class="acct-list">
              <For each={providerRows()}>{connection => <CloudUsageRow connection={connection} />}</For>
            </ul>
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
