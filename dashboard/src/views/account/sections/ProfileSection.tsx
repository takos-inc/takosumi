/** Profile, browser preferences, and the current device's sign-out. */
import "../../../styles/account-views.css";
import { createEffect, createMemo, createResource, createSignal, ErrorBoundary, For, lazy, onCleanup, Show, Suspense, type JSX } from "solid-js";
import { A, useIsRouting, useNavigate } from "@solidjs/router";
import { Bell, ChevronRight, ExternalLink, KeyRound, Receipt } from "lucide-solid";
import { currentSessionCheck, readSharedAccountProfile, signOutSession, type SessionRecord } from "../lib/session.ts";
import {
  accountProfileReturnKey,
  readAccountProfileReturn,
  refreshAccountProfileReturn,
  type AccountProfileReturnScope,
} from "../lib/profile-return-cache.ts";
import { intlLocale, locale, localeLoadState, setLocale, t } from "../../../i18n/index.ts";
import type { MessageKey } from "../../../i18n/index.ts";
import {
  setThemePreference,
  themePreference,
  type ThemePreference,
} from "../../../lib/theme.ts";
import {
  installHandlerRegistered,
  installHandlerSupported,
  registerInstallHandler,
} from "../../../lib/install-handler.ts";
import {
  loadPlatformContributions,
  platformContributionDescription,
  platformContributionLabel,
  platformContributionsForSlot,
} from "../../../lib/platform-contributions.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { listPersonalUsagePage } from "../../../lib/control-api-usage.ts";
import { isKnownSharedAuthRoutePresent } from "../../../lib/shared-auth-session-preflight.ts";
import { isImeComposing } from "../../../lib/ime.ts";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
import { useLazyChunkError } from "../../../lib/lazy-chunk-error.ts";
import { routeModule } from "../../../lib/route-module.ts";
import { Button, Select } from "../../../components/ui/index.ts";
import {
  compactRunQuotaDisplayRows,
  runQuotaDisplayRows,
  runQuotaDurationLabel,
} from "../lib/run-quota.ts";
import RunnerSettings from "../components/RunnerSettings.tsx";
import CustomerComputePolicySettings from "../components/CustomerComputePolicySettings.tsx";

// A shared issuer owns sign-in settings. Keep local password and passkey
// controls out of the shared account page and off unrelated subroutes.
const SignInMethodsCard = lazy(routeModule(() => import("../components/SignInMethodsCard.tsx")));

const ACCOUNT_LINK_ICONS = { usage: Receipt, cli: KeyRound, devices: Bell } as const;

function SignInMethodsLoadError(props: {
  readonly error: unknown;
  readonly retry: () => void;
}) {
  const chunkError = useLazyChunkError(props.error, { autoReloadStaleAsset: true });
  const { offline, isOfflineError: unrequested, isStaleAsset: staleAsset } = chunkError;
  const handleRetry = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    if (offline()) return;
    const container = event.currentTarget.closest<HTMLElement>(".acct-profile");
    const hadFocus = document.activeElement === event.currentTarget;
    props.retry();
    if (!hadFocus) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const next =
        container?.querySelector<HTMLElement>(
          "#account-sign-in-methods-heading, [data-testid='sign-in-methods-load-error'] button:not([disabled])",
        ) ?? document.getElementById("main");
      next?.focus({ preventScroll: true });
    });
  };
  return (
    <div class="tg-settings-actions" data-testid="sign-in-methods-load-error">
      <p class="tg-settings-note" role="alert">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : staleAsset
            ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")
            : t("common.fetchFailedGeneric")}
      </p>
      <Show
        when={staleAsset}
        fallback={
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline()}
            onClick={handleRetry}
          >
            {t("common.retry")}
          </Button>
        }
      >
        <Button
          type="button"
          size="sm"
          variant="secondary"
          busy={chunkError.isCheckingReload()}
          disabled={offline()}
          onClick={chunkError.reload}
        >
          {t("errorBoundary.reload")}
        </Button>
      </Show>
    </div>
  );
}

const THEME_LABEL_KEY: Record<ThemePreference, MessageKey> = {
  system: "theme.system",
  light: "theme.light",
  dark: "theme.dark",
};
const THEMES = ["system", "light", "dark"] as const;

function contributionHref(href: string): string {
  const workspaceId = currentWorkspaceId();
  if (!workspaceId) return href;
  const separator = href.includes("?") ? "&" : "?";
  return `${href}${separator}workspaceId=${encodeURIComponent(workspaceId)}`;
}

// The shell preloads this section before the account route may have started.
// Importing the route here would also start its script outside routeModule.
type ProfileLink = keyof typeof ACCOUNT_LINK_ICONS;

export default function ProfileSection(props: {
  readonly session: SessionRecord;
  readonly links: readonly { id: ProfileLink; href: string; labelKey: MessageKey }[];
  readonly preloadSection: (id: ProfileLink) => void;
  readonly children?: JSX.Element;
}) {
  const preloadAccountSection = (id: ProfileLink) => props.preloadSection(id);
  const nav = useNavigate();
  let profileSectionRef: HTMLElement | undefined;
  let installTargetRowRef: HTMLDivElement | undefined;
  let signOutAction!: HTMLButtonElement;
  let cancelSignOut!: HTMLButtonElement;
  const [signingOut, setSigningOut] = createSignal(false);
  const [confirmingSignOut, setConfirmingSignOut] = createSignal(false);
  const [signOutUnavailable, setSignOutUnavailable] = createSignal(false);
  const [retryingProfile, setRetryingProfile] = createSignal(false);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const installHandlerAvailable = installHandlerSupported();
  const [handlerRegistered, setHandlerRegistered] = createSignal(
    installHandlerRegistered(),
  );
  const [handlerJustRegistered, setHandlerJustRegistered] = createSignal(false);
  const sharedAccount = isKnownSharedAuthRoutePresent();
  const profileScope = createMemo<AccountProfileReturnScope>(() => ({
    subject: props.session.subject,
    accountId: props.session.primaryAccountId ?? props.session.subject,
    workspaceId: currentWorkspaceId() || undefined,
  }));
  const profileScopeKey = createMemo(() => accountProfileReturnKey(profileScope()));
  const [returnedProfile, setReturnedProfile] = createSignal<{
    readonly key: string;
    readonly value: NonNullable<ReturnType<typeof readAccountProfileReturn>>;
  }>();
  const [sharedProfile, { refetch: retryProfile }] = createResource(
    // Re-verifying the same identity can replace its session object. Keep
    // the request keyed by the actual identity, not object reference.
    () => sharedAccount ? profileScopeKey() : null,
    async (key) => {
      const scope = profileScope();
      const previous = readAccountProfileReturn(scope);
      setReturnedProfile(previous ? { key, value: previous } : undefined);
      const value = await refreshAccountProfileReturn(scope, () => readSharedAccountProfile(scope.subject));
      return { key, value };
    },
  );
  // A short visit on the way to e.g. CLI keys needs neither a usage
  // request nor the optional list of operator links. Keep the profile and
  // personal destinations independent of these slower sections.
  const routing = useIsRouting();
  const [extrasFor, setExtrasFor] = createSignal<string>();
  createEffect(() => {
    const key = profileScopeKey();
    if (extrasFor() === key || routing()) return;
    const current = currentSessionCheck();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!document.hidden) {
        timer = setTimeout(() => {
          if (!document.hidden && !routing() && current()) setExtrasFor(key);
        }, 180);
      }
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    onCleanup(() => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    });
  });
  const extras = () => extrasFor() === profileScopeKey() ? extrasFor() : undefined;
  const [contributions] = createResource(extras, loadPlatformContributions);
  const [accountQuota] = createResource(extras, async () => {
    try {
      const page = await listPersonalUsagePage(undefined, { limit: 1 });
      return page.runQuota;
    } catch {
      // Usage/quota is optional on self-host deployments without free-tier limits.
      return undefined;
    }
  });
  const quotaRows = () => runQuotaDisplayRows(readyOrUndefined(accountQuota));
  const compactQuotaRows = () => compactRunQuotaDisplayRows(quotaRows());
  const quotaDurationLabel = () =>
    runQuotaDurationLabel(readyOrUndefined(accountQuota));
  const profile = () => {
    if (!sharedAccount) return props.session;
    const key = profileScopeKey();
    const latest = readyOrUndefined(sharedProfile);
    if (latest?.key === key) return latest.value;
    const returned = returnedProfile();
    return returned?.key === key ? returned.value : undefined;
  };
  const accountPages = () =>
    platformContributionsForSlot(readyOrUndefined(contributions), "navigation.manage");

  const registerThisDevice = () => {
    try {
      registerInstallHandler();
      setHandlerRegistered(true);
      setHandlerJustRegistered(true);
      queueMicrotask(() => {
        if (disposed || typeof document === "undefined") return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        if (installTargetRowRef?.isConnected) {
          installTargetRowRef.focus({ preventScroll: true });
        }
      });
    } catch {
      // The browser refused (no gesture / private mode); keep offering it.
    }
  };

  const signOut = async () => {
    if (signingOut()) return;
    setSigningOut(true);
    setSignOutUnavailable(false);
    let completed = false;
    try {
      completed = await signOutSession();
    } catch {
      completed = false;
    } finally {
      setSigningOut(false);
    }
    if (!completed) {
      setSignOutUnavailable(true);
      return;
    }
    nav("/sign-in");
  };

  const cancelSignOutConfirm = () => {
    if (signingOut()) return;
    setConfirmingSignOut(false);
    requestAnimationFrame(() => signOutAction?.focus());
  };

  const handleRetryProfile = () => {
    if (retryingProfile() || sharedProfile.loading) return;
    setRetryingProfile(true);
    void Promise.resolve(retryProfile()).finally(() => {
      if (disposed) return;
      setRetryingProfile(false);
      if (profile() && typeof document !== "undefined") {
        queueMicrotask(() => {
          if (disposed) return;
          const active = document.activeElement;
          if (active && active !== document.body && active !== document.documentElement) return;
          profileSectionRef?.focus({ preventScroll: true });
        });
      }
    });
  };

  const profilePending = () =>
    sharedProfile.loading && profile() === undefined && !retryingProfile();
  const identityRows = () => [
    {
      label: t("account.profile.displayName"),
      value: profile()?.displayName ?? t("account.profile.notSet"),
    },
    {
      label: t("account.profile.email"),
      value: profile()?.email ?? t("account.profile.notSet"),
    },
    ...(props.session.provider
      ? [{ label: t("account.profile.provider"), value: props.session.provider }]
      : []),
  ];

  return (
    <div class="acct-stack acct-profile">
      <section
        ref={profileSectionRef}
        tabindex="-1"
        class="tg-settings-section"
        aria-label={t("account.profile.title")}
      >
        <Show when={profilePending() || profile()} fallback={
          <div class="acct-profile-retry">
            <Show when={retryingProfile() || sharedProfile.loading}>
              <span class="sr-only" role="status">{t("common.loading")}</span>
            </Show>
            <p class="tg-settings-note" role="alert">{t("account.profile.loadFailed")}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              busy={retryingProfile() || sharedProfile.loading}
              onClick={handleRetryProfile}
            >
              {t("common.retry")}
            </Button>
          </div>
        }>
          <Show when={profilePending()}>
            <span class="sr-only" role="status">{t("common.loading")}</span>
          </Show>
          <dl
            class="tg-settings-group acct-identity"
            classList={{ "acct-profile-pending": profilePending(), "tg-settings-values": !profilePending() }}
            aria-hidden={profilePending() || undefined}
          >
            <For each={identityRows()}>
              {(item) => (
                <div class="tg-settings-row">
                  <dt class="tg-settings-label">{item.label}</dt>
                  <dd class="tg-settings-value">{profilePending() ? undefined : item.value}</dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
        <p class="tg-settings-note">{t("account.profile.nameHint")}</p>
      </section>

      {props.children ?? (
        <nav class="tg-settings-group" aria-label={t("account.sectionsLabel")}>
          <For each={props.links}>
            {(item) => {
              const Icon = ACCOUNT_LINK_ICONS[item.id];
              return (
                <A
                  href={item.href}
                  class="tg-settings-row tg-settings-link"
                  data-account-section={item.id}
                  onPointerEnter={() => preloadAccountSection(item.id)}
                  onFocus={() => preloadAccountSection(item.id)}
                  onTouchStart={() => preloadAccountSection(item.id)}
                >
                  <span class="tg-settings-symbol"><Icon size={17} aria-hidden="true" /></span>
                  <span class="tg-settings-label">{t(item.labelKey)}</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </A>
              );
            }}
          </For>
        </nav>
      )}

      <section class="tg-settings-section acct-preferences" aria-labelledby="account-preferences-heading">
        <h2 id="account-preferences-heading" class="tg-settings-heading">{t("account.preferences.title")}</h2>
        <div class="tg-settings-group">
          <label class="tg-settings-row">
            <span class="tg-settings-label">{t("account.language.title")}</span>
            <Select
              name="language"
              aria-busy={localeLoadState() === "loading"}
              class="tg-settings-select"
              aria-label={t("account.language.title")}
              value={locale()}
              onChange={(event) => {
                const select = event.currentTarget;
                const language = event.currentTarget.value;
                select.value = locale();
                if (language === "ja" || language === "en") {
                  void setLocale(language).then((applied) => {
                    if (!applied) select.value = locale();
                  });
                }
              }}
            >
              <option value="ja" lang="ja" selected={locale() === "ja"}>日本語</option>
              <option value="en" lang="en" selected={locale() === "en"}>English</option>
            </Select>
          </label>
          <Show when={localeLoadState() === "failed"}>
            <p class="tg-settings-note" role="alert">{t("shell.languageUnavailable")}</p>
          </Show>
          <label class="tg-settings-row">
            <span class="tg-settings-label">{t("account.theme.title")}</span>
            <Select
              name="theme"
              class="tg-settings-select"
              aria-label={t("account.theme.title")}
              value={themePreference()}
              onChange={(event) => {
                const theme = event.currentTarget.value;
                if (theme === "system" || theme === "light" || theme === "dark")
                  setThemePreference(theme);
              }}
            >
              <For each={THEMES}>
                {(theme) => <option value={theme} selected={themePreference() === theme}>{t(THEME_LABEL_KEY[theme])}</option>}
              </For>
            </Select>
          </label>
        </div>
      </section>

      <RunnerSettings session={props.session} />
      <CustomerComputePolicySettings session={props.session} />

      <section class="tg-settings-section" aria-label={t("account.installTarget.title")}>
        <div class="tg-settings-group">
          <div
            ref={installTargetRowRef}
            tabindex="-1"
            class="tg-settings-row tg-settings-row-wrap"
          >
            <span class="tg-settings-label">{t("account.installTarget.title")}</span>
            <Show when={installHandlerAvailable && !handlerRegistered()} fallback={
              <span class="tg-settings-value">
                {installHandlerAvailable
                  ? t("account.installTarget.registered")
                  : t("account.installTarget.unsupported")}
              </span>
            }>
              <Button variant="secondary" size="sm" type="button" onClick={registerThisDevice}>
                {t("account.installTarget.register")}
              </Button>
            </Show>
          </div>
        </div>
        <Show when={handlerJustRegistered()}>
          <p class="tg-settings-note" role="status">{t("account.installTarget.done")}</p>
        </Show>
      </section>

      <section class="tg-settings-section acct-sign-out" aria-label={t("account.signOut.title")}>
        <div class="tg-settings-group">
          <Show when={confirmingSignOut()} fallback={
            <button
              ref={signOutAction}
              class="tg-settings-row tg-settings-link"
              type="button"
              onClick={() => {
                setSignOutUnavailable(false);
                setConfirmingSignOut(true);
                requestAnimationFrame(() => cancelSignOut?.focus());
              }}
            >
              <span class="tg-settings-label">{t("account.signOut.cta")}</span>
            </button>
          }>
            <div
              onKeyDown={(event) => {
                if (event.key === "Escape" && !isImeComposing(event) && !signingOut()) {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelSignOutConfirm();
                }
              }}
            >
              <div class="tg-settings-row tg-settings-row-wrap">
                <span class="tg-settings-label">{t("account.signOut.confirm")}</span>
                <div class="tg-settings-actions">
                  <Button variant="secondary" size="sm" type="button" busy={signingOut()} onClick={signOut}>
                    {t("shell.signOut")}
                  </Button>
                  <Button
                    ref={cancelSignOut}
                    variant="ghost"
                    size="sm"
                    type="button"
                    disabled={signingOut()}
                    onClick={cancelSignOutConfirm}
                  >
                    {t("common.cancel")}
                  </Button>
                </div>
              </div>
              <Show when={signOutUnavailable()}>
                <p role="alert">{t("account.signOut.unavailable")}</p>
              </Show>
            </div>
          </Show>
        </div>
      </section>

      {/* Late-loading sign-in methods and metadata must never move a preference
          or the sign-out controls under an existing pointer, touch or keyboard
          selection. */}
      <Show when={!sharedAccount}>
        <ErrorBoundary
          fallback={(error, retry) => (
            <SignInMethodsLoadError error={error} retry={retry} />
          )}
        >
          <Suspense
            fallback={
              <div class="tg-settings-actions">
                <p class="tg-settings-note" role="status">{t("common.loading")}</p>
              </div>
            }
          >
            <SignInMethodsCard session={props.session} issuerOwned={!sharedAccount} />
          </Suspense>
        </ErrorBoundary>
      </Show>

      <Show when={accountPages().length > 0}>
        <section class="tg-settings-section" aria-labelledby="account-pages-heading">
          <h2 id="account-pages-heading" class="tg-settings-heading">{t("account.morePages.title")}</h2>
          <div class="tg-settings-group">
            <For each={accountPages()}>
              {(contribution) => (
                <a
                  href={contributionHref(contribution.href)}
                  class="tg-settings-row tg-settings-link"
                  rel="external"
                  title={platformContributionDescription(contribution, intlLocale())}
                >
                  <span class="tg-settings-label">{platformContributionLabel(contribution, intlLocale())}</span>
                  <ExternalLink size={15} aria-hidden="true" />
                </a>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show
        when={quotaRows().length > 0 || quotaDurationLabel() !== undefined}
      >
        <section
          class="tg-settings-section"
          aria-labelledby="account-quota-heading"
          data-testid="account-run-quota-summary"
        >
          <A
            class="tg-settings-row tg-settings-link acct-quota-compact"
            href="/account/usage"
            aria-labelledby="account-quota-heading"
            aria-describedby="account-quota-metrics"
            title={t("billing.quota.viewUsage")}
            onPointerEnter={() => preloadAccountSection("usage")}
            onFocus={() => preloadAccountSection("usage")}
            onTouchStart={() => preloadAccountSection("usage")}
          >
            <div class="tg-settings-row-text">
              <h2 id="account-quota-heading" class="tg-settings-heading">
                {t(quotaRows().some((row) => row.key === "today" || row.key === "month") ? "billing.quota.title" : "billing.quota.safetyTitle")}
              </h2>
              <div class="acct-quota-compact-metrics" id="account-quota-metrics">
                <For each={compactQuotaRows()}>
                  {(row) => (
                    <span data-quota-metric={row.key}>
                      {t(row.labelKey)}: {t(row.ratioKey, { used: row.used, limit: row.limit })}
                    </span>
                  )}
                </For>
                <Show when={compactQuotaRows().length === 0 && quotaDurationLabel()}>
                  {(duration) => (
                    <span data-quota-metric="maxDuration">
                      {t("billing.quota.maxDuration")}: {duration()}
                    </span>
                  )}
                </Show>
              </div>
            </div>
            <ChevronRight size={16} aria-hidden="true" />
          </A>
        </section>
      </Show>
    </div>
  );
}
