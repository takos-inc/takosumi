/**
 * Standalone StoreBrowser presentation (`!props.onSelectListing`), loaded
 * lazily only when a host embeds StoreBrowser without a dedicated detail route.
 */
import {
  createSignal,
  ErrorBoundary,
  For,
  lazy,
  Match,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js";
import type { AggregatedTcsListing, TcsLocale } from "../../lib/tcs-aggregate.ts";
import type { TcsListing } from "../../lib/tcs-client.ts";
import type { InstalledAppSummary } from "takosumi-contract";
import type { VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import { openModalDialog } from "../../lib/modal-dialog.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import { appPageHref } from "../../lib/app-url.ts";
import Skeleton from "../../components/ui/Skeleton.tsx";
import { tcsCategoryLabel } from "./store-labels.ts";
import "./StoreBrowserStandalone.css";

const StoreFallbackDrawer = lazy(
  routeModule(() => import("./StoreFallbackDrawer.tsx")),
);

const STR = {
  alsoOn: { ja: "他にもあり", en: "also elsewhere" },
  install: { ja: "インストール", en: "Install" },
  installAria: { ja: "インストール: {name}", en: "Install {name}" },
  installedUnknown: { ja: "インストール状況を確認できません", en: "Install status unavailable" },
  installedPartial: { ja: "確認できた範囲では{count}件インストール済み", en: "At least {count} installed" },
  installedUnknownHint: {
    ja: "既存アプリとの一致を確認できませんでした。続ける前にアプリ一覧を確認してください。",
    en: "Existing apps could not be checked. Review your apps before continuing.",
  },
  loadingAnnounce: { ja: "読み込み中…", en: "Loading…" },
  close: { ja: "閉じる", en: "Close" },
  retry: { ja: "再試行", en: "Retry" },
  reload: { ja: "再読み込み", en: "Reload" },
  offline: {
    ja: "オフラインです。接続が戻ったら再試行してください。",
    en: "You’re offline. Try again when you’re connected.",
  },
  detailsLoadFailed: {
    ja: "詳細を読み込めませんでした。",
    en: "Couldn’t load details.",
  },
  installed: { ja: "インストール済み", en: "Installed" },
  installedCount: { ja: "{count}件インストール済み", en: "{count} installed" },
  open: { ja: "開く", en: "Open" },
  openAria: { ja: "開く: {name}", en: "Open {name}" },
  inDevelopment: { ja: "開発中", en: "In development" },
  manage: { ja: "管理", en: "Manage" },
  manageAria: { ja: "管理: {name}", en: "Manage {name}" },
  installAnother: { ja: "もう1つ入れる", en: "Install another" },
  installAnotherHint: {
    ja: "別のアプリとして新しくインストールします。データや設定は共有されません。",
    en: "This installs a separate app. Its data and settings are not shared.",
  },
} as const;

function s(key: keyof typeof STR, locale: TcsLocale): string {
  return STR[key][locale];
}

function pick(t: { ja: string; en: string }, locale: TcsLocale): string {
  return (locale === "ja" ? t.ja : t.en) || t.en || t.ja;
}

function FallbackDrawerShell(props: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: JSX.Element;
}) {
  let overlayRef: HTMLDivElement | undefined;
  let surfaceRef: HTMLElement | undefined;
  onMount(() =>
    onCleanup(
      openModalDialog({
        overlay: () => overlayRef,
        surface: () => surfaceRef,
        onDismiss: props.onClose,
      }),
    ),
  );
  return (
    <div class="tcs-overlay" ref={overlayRef} onClick={props.onClose}>
      <aside
        class="tcs-detail"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        tabindex="-1"
        ref={surfaceRef}
        onClick={(event) => event.stopPropagation()}
      >
        {props.children}
      </aside>
    </div>
  );
}

function FallbackDrawerLoadError(props: {
  readonly error: unknown;
  readonly title: string;
  readonly locale: TcsLocale;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  const offline = createOfflineState();
  if (staleAsset) {
    if (!offline()) reloadForStaleAsset(props.error);
    onCleanup(() => cancelDashboardRecovery(props.error));
  }
  const handleRetry = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    if (offline()) return;
    const dialog = event.currentTarget.closest<HTMLElement>('[role="dialog"]');
    const hadFocus = document.activeElement === event.currentTarget;
    props.onRetry();
    if (!hadFocus) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const next =
        dialog?.querySelector<HTMLElement>("button:not([disabled]), a[href]") ?? dialog;
      next?.focus({ preventScroll: true });
    });
  };
  return (
    <>
      <header>
        <h2>{props.title}</h2>
        <button type="button" class="tcs-btn tcs-sm" onClick={props.onClose}>
          {s("close", props.locale)}
        </button>
      </header>
      <p class="tcs-err" role="alert">
        {s(offline() || unrequested ? "offline" : "detailsLoadFailed", props.locale)}
      </p>
      <div class="tcs-detail-actions">
        <Show
          when={staleAsset}
          fallback={
            <button
              type="button"
              class="tcs-btn tcs-sm"
              disabled={offline()}
              onClick={handleRetry}
            >
              {s("retry", props.locale)}
            </button>
          }
        >
          <button
            type="button"
            class="tcs-btn tcs-sm"
            disabled={offline()}
            aria-disabled={offline() || checkingDashboardAsset(props.error) ? "true" : undefined}
            aria-busy={checkingDashboardAsset(props.error) ? "true" : undefined}
            onClick={() => {
              if (!offline() && !checkingDashboardAsset(props.error)) {
                reloadDashboard(props.error);
              }
            }}
          >
            {s("reload", props.locale)}
          </button>
        </Show>
      </div>
    </>
  );
}

export interface StoreBrowserStandaloneProps {
  readonly locale: TcsLocale;
  readonly displayed: readonly AggregatedTcsListing[];
  readonly installedAppsLoading?: boolean;
  readonly installedAppsError?: boolean;
  readonly installedAppsComplete?: boolean;
  readonly installedFor: (listing: TcsListing) => readonly InstalledAppSummary[];
  readonly activitiesFor: (listing: TcsListing) => readonly VerifiedInstallActivity[];
  readonly openAnchorFor: (app: InstalledAppSummary) => { readonly href: string; readonly target?: string; readonly rel?: string } | undefined;
  readonly isInDevelopment: (listing: TcsListing) => boolean;
  readonly publisherLabel: (listing: TcsListing) => string;
  readonly renderIcon: (listing: TcsListing) => JSX.Element;
  readonly renderCardTitle: (listing: AggregatedTcsListing, onSelect: (listing: AggregatedTcsListing) => void) => JSX.Element;
  readonly renderActivityLink: (listing: TcsListing, activity: VerifiedInstallActivity, prominent: boolean) => JSX.Element;
  readonly renderRetryInstalledApps: () => JSX.Element;
  readonly onPreloadListing: () => void;
  readonly onSelectListing: (listing: AggregatedTcsListing) => void;
  readonly onConfigureListing: (listing: TcsListing) => void;
}

export default function StoreBrowserStandalone(props: StoreBrowserStandaloneProps) {
  const [selected, setSelected] = createSignal<AggregatedTcsListing | null>(null);

  const selectListing = (listing: AggregatedTcsListing) => {
    props.onSelectListing(listing);
    setSelected(listing);
  };

  const configureListing = (listing: TcsListing) => {
    setSelected(null);
    props.onConfigureListing(listing);
  };

  const installedLabel = (count: number) => count === 1
    ? s("installed", props.locale)
    : s("installedCount", props.locale).replace("{count}", String(count));
  const installedPartialLabel = (count: number) =>
    s("installedPartial", props.locale).replace("{count}", String(count));

  const unknownInstalledStatus = () => (
    <div class="tcs-installed-choice" data-testid="store-installed-unknown">
      <p class="tcs-installed-label" role={props.installedAppsError ? "alert" : "status"}>
        {s("installedUnknown", props.locale)}
      </p>
      <p class="tcs-installed-hint">{s("installedUnknownHint", props.locale)}</p>
      {props.renderRetryInstalledApps()}
    </div>
  );

  const installButton = (listing: TcsListing, prominent = false, showInDevelopmentPill = true) => {
    const activities = props.activitiesFor(listing);
    if (activities.length) {
      return <For each={activities}>{activity => props.renderActivityLink(listing, activity, prominent)}</For>;
    }
    return installButtonWithoutActivity(listing, prominent, showInDevelopmentPill);
  };

  const installButtonWithoutActivity = (
    listing: TcsListing,
    prominent = false,
    showInDevelopmentPill = true,
  ) => {
    const installed = () => props.installedFor(listing);
    const disabled = () => props.isInDevelopment(listing);
    const verifiedComplete = () => props.installedAppsComplete === true &&
      !props.installedAppsLoading && !props.installedAppsError;
    return (
      <Switch fallback={unknownInstalledStatus()}>
        <Match when={props.installedAppsLoading}>
          <div class="tcs-installed-choice" data-testid="store-installed-loading" role="status">
            <span class="tcs-installed-label">{s("loadingAnnounce", props.locale)}</span>
          </div>
        </Match>
        <Match when={disabled()}>
          <Show when={showInDevelopmentPill}>
            <span class="tcs-status-pill" data-testid="tcs-in-development">
              {s("inDevelopment", props.locale)}
            </span>
          </Show>
        </Match>
        <Match when={installed().length > 0}>
          <div class="tcs-installed-choice" data-testid="store-installed-choice">
            <span class="tcs-installed-label">{verifiedComplete()
              ? installedLabel(installed().length)
              : installedPartialLabel(installed().length)}</span>
            <Show when={!verifiedComplete()}>
              <p class="tcs-installed-hint">{s("installedUnknownHint", props.locale)}</p>
            </Show>
            <For each={installed()}>{(app) => {
              const multiple = () => installed().length > 1;
              const label = () => multiple() ? app.name : pick(app.displayName ?? listing.name, props.locale);
              const target = () => props.openAnchorFor(app);
              return (
                <>
                  <Show when={target()}>{(anchor) => (
                    <a class="tcs-btn tcs-primary" {...anchor()} aria-label={s("openAria", props.locale).replace("{name}", label())}>
                      {s("open", props.locale)}<Show when={multiple()}> · {label()}</Show>
                    </a>
                  )}</Show>
                  <a
                    class={target() ? "tcs-btn tcs-quiet" : "tcs-btn tcs-primary"}
                    href={appPageHref(app.capsuleId)}
                    aria-label={s("manageAria", props.locale).replace("{name}", label())}
                  >
                    {s("manage", props.locale)}<Show when={multiple()}> · {label()}</Show>
                  </a>
                </>
              );
            }}</For>
            <Show when={verifiedComplete()}>
              <button
                type="button"
                class="tcs-btn"
                aria-label={`${s("installAnother", props.locale)}: ${pick(listing.name, props.locale)}`}
                onClick={() => configureListing(listing)}
              >
                {s("installAnother", props.locale)}
              </button>
              <p class="tcs-installed-hint">{s("installAnotherHint", props.locale)}</p>
            </Show>
            <Show when={!verifiedComplete()}>
              {props.renderRetryInstalledApps()}
            </Show>
          </div>
        </Match>
        <Match when={verifiedComplete()}>
          <button
            type="button"
            class={prominent ? "tcs-btn tcs-primary" : "tcs-btn tcs-install"}
            aria-label={s("installAria", props.locale).replace(
              "{name}",
              pick(listing.name, props.locale),
            )}
            onPointerEnter={props.onPreloadListing}
            onFocus={props.onPreloadListing}
            onTouchStart={props.onPreloadListing}
            onClick={() => configureListing(listing)}
          >
            {s("install", props.locale)}
          </button>
        </Match>
      </Switch>
    );
  };

  return (
    <>
      <div class="tcs-grid">
        <For each={props.displayed}>
          {(listing) => (
            <div class="tcs-card" data-tcs-listing-id={listing.id}>
              <div class="tcs-card-top">
                {props.renderIcon(listing)}
                <div class="tcs-card-main">
                  {props.renderCardTitle(listing, selectListing)}
                  <Show when={listing.category || props.publisherLabel(listing)}>
                    <div class="tcs-card-sub">
                      <Show when={listing.category}>
                        {(category) => (
                          <span class="tcs-tag tcs-card-cat">
                            {tcsCategoryLabel(category(), props.locale)}
                          </span>
                        )}
                      </Show>
                      <Show when={props.publisherLabel(listing)}>
                        {(publisher) => <p class="tcs-card-by">{publisher()}</p>}
                      </Show>
                    </div>
                  </Show>
                </div>
              </div>
              <Show when={pick(listing.description, props.locale)}>
                {(description) => <p class="tcs-card-desc">{description()}</p>}
              </Show>
              <Show when={listing.seenOn.length > 1}>
                <div class="tcs-card-meta">
                  <span class="tcs-tag tcs-muted">
                    +{listing.seenOn.length - 1} {s("alsoOn", props.locale)}
                  </span>
                </div>
              </Show>
              <div class="tcs-card-actions">{installButton(listing)}</div>
            </div>
          )}
        </For>
      </div>

      <Show when={selected()}>
        {(listing) => (
          <FallbackDrawerShell
            title={pick(listing().name, props.locale)}
            onClose={() => setSelected(null)}
          >
            <ErrorBoundary
              fallback={(error, retry) => (
                <FallbackDrawerLoadError
                  error={error}
                  title={pick(listing().name, props.locale)}
                  locale={props.locale}
                  onRetry={retry}
                  onClose={() => setSelected(null)}
                />
              )}
            >
              <Suspense
                fallback={
                  <div aria-busy="true">
                    <header>
                      <h2>{pick(listing().name, props.locale)}</h2>
                      <button type="button" class="tcs-btn tcs-sm" onClick={() => setSelected(null)}>
                        {s("close", props.locale)}
                      </button>
                    </header>
                    <span class="sr-only" role="status">{s("loadingAnnounce", props.locale)}</span>
                    <section>
                      <div class="tcs-detail-list">
                        <Skeleton variant="row" count={3} />
                      </div>
                    </section>
                  </div>
                }
              >
                <StoreFallbackDrawer
                  managedModal
                  locale={props.locale}
                  name={pick(listing().name, props.locale)}
                  description={pick(listing().description, props.locale)}
                  sourceUrl={listing().source.url}
                  inDevelopment={props.isInDevelopment(listing())}
                  icon={props.renderIcon(listing())}
                  actions={installButton(listing(), true, false)}
                  onClose={() => setSelected(null)}
                />
              </Suspense>
            </ErrorBoundary>
          </FallbackDrawerShell>
        )}
      </Show>
    </>
  );
}
