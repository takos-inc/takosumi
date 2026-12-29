/**
 * Lazy popover body for TopBar's UserMenu: notifications, account, docs,
 * language, theme, and sign-out. Loaded on trigger intent or click so every
 * signed-in route stays free of popover code, icons, and styles until opened.
 */
import "./UserMenuPopover.css";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import { Bell, HelpCircle, LogOut, ReceiptText, UserCircle2 } from "lucide-solid";
import {
  onSessionChange,
  peekSession,
  signOutSession,
  type SessionRecord,
} from "../../lib/session.ts";
import {
  locale,
  localeLoadState,
  setLocale,
  t,
  type MessageKey,
} from "../../../../i18n/index.ts";
import {
  setThemePreference,
  themePreference,
  type ThemePreference,
} from "../../../../lib/theme.ts";
import { dashboardDocsHref, hasPlatformExtensionCapability, isTakosEmbeddedRuntime } from "../../../../lib/runtime-capabilities.ts";
import { billingReadOnly } from "../../lib/billing-display.ts";
import { appOwnershipAvailable } from "../../../../lib/control-api-core.ts";
import { readyOrUndefined } from "../../../../lib/resource-read.ts";
import { currentWorkspaceId } from "../../../../lib/workspace-state.ts";
import { liveAttentionBadgeCount } from "../../../../lib/live-attention.ts";

type NotificationsModule = typeof import("../../../../lib/notifications.ts");
let cachedNotificationsModule: NotificationsModule | undefined;
let inflightNotificationsModule: Promise<NotificationsModule> | undefined;

function loadNotificationsModule(): Promise<NotificationsModule> {
  if (cachedNotificationsModule) {
    return Promise.resolve(cachedNotificationsModule);
  }
  if (!inflightNotificationsModule) {
    inflightNotificationsModule = import("../../../../lib/notifications.ts").then(
      (mod) => {
        cachedNotificationsModule = mod;
        return mod;
      },
      (error) => {
        inflightNotificationsModule = undefined;
        throw error;
      },
    );
  }
  return inflightNotificationsModule;
}

// The Takos embedded shell keeps its external docs site; the standalone
// dashboard links same-origin `/docs/` (the platform worker serves docs on the
// same origin), so a self-hosted or local deployment never points at the
// operator's hosted host.
const THEME_LABEL_KEY: Record<ThemePreference, MessageKey> = {
  system: "theme.system",
  light: "theme.light",
  dark: "theme.dark",
};

export interface UserMenuPopoverProps {
  readonly menuId: string;
  readonly signingOut: boolean;
  readonly onSigningOutChange: (busy: boolean) => void;
  readonly closeMenu: (restoreFocus?: boolean) => void;
  readonly onMount?: () => void;
}

export default function UserMenuPopover(props: UserMenuPopoverProps) {
  const [session, setSession] = createSignal<SessionRecord | null>(peekSession());
  const [signOutUnavailable, setSignOutUnavailable] = createSignal(false);
  const nav = useNavigate();
  const location = useLocation();
  let disposed = false;

  onMount(() => {
    // The first peekSession() can still be null while /session/me is inflight;
    // subscribe so displayName/email fill in once it resolves without kicking
    // off a background session refresh on popover open.
    setSession(peekSession());
    const unsubscribe = onSessionChange(setSession);
    props.onMount?.();
    onCleanup(() => {
      disposed = true;
      unsubscribe();
      props.onSigningOutChange(false);
    });
  });

  // Ownership detection and notification module/feed loading begin only when
  // the popover mounts. Ordinary page navigation does not pay for notification
  // code or API reads.
  const [personalApps] = createResource(
    () => true,
    () => appOwnershipAvailable(),
  );
  const [notificationsMod, setNotificationsMod] = createSignal(
    cachedNotificationsModule,
  );
  const personalAppsReady = () => readyOrUndefined(personalApps);
  const appNotifications = () => !personalApps.error && personalAppsReady() === true;
  const legacyNotifications = () => !personalApps.error && personalAppsReady() === false;
  createEffect(() => {
    if (notificationsMod()) return;
    void loadNotificationsModule()
      .then((mod) => {
        if (!disposed) setNotificationsMod(() => mod);
      })
      .catch(() => {});
  });
  createEffect(() => {
    const notifications = notificationsMod();
    if (!notifications) return;
    const { refreshNotificationFeed, refreshWorkspaceNotificationFeed } =
      notifications;
    if (appNotifications()) {
      void refreshNotificationFeed().catch(() => {});
      return;
    }
    const workspaceId = legacyNotifications() ? currentWorkspaceId() : "";
    if (workspaceId) {
      void refreshWorkspaceNotificationFeed(workspaceId).catch(() => {});
    }
  });
  const badge = createMemo(() => {
    if (appNotifications()) {
      const live = liveAttentionBadgeCount();
      if (live !== undefined) return live;
      const notifications = notificationsMod();
      if (!notifications) return 0;
      const { attentionCount, notificationFeed } = notifications;
      return attentionCount(notificationFeed());
    }
    const workspaceId = legacyNotifications() ? currentWorkspaceId() : "";
    if (!workspaceId) return 0;
    const notifications = notificationsMod();
    if (!notifications) return 0;
    const { attentionCount, workspaceNotificationFeed } = notifications;
    return attentionCount(workspaceNotificationFeed(workspaceId), workspaceId);
  });

  const selectLocale = (next: "ja" | "en") => {
    if (localeLoadState() === "loading") return;
    void setLocale(next);
  };

  const label = () => {
    const s = session();
    if (!s) return "-";
    return s.displayName ?? s.email ?? t("nav.account");
  };

  const opensNewTab = (event: MouseEvent): boolean =>
    event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

  const signOut = async () => {
    if (props.signingOut) return;
    props.onSigningOutChange(true);
    setSignOutUnavailable(false);
    let completed = false;
    try {
      completed = await signOutSession();
    } catch {
      completed = false;
    } finally {
      props.onSigningOutChange(false);
    }
    if (disposed) return;
    if (!completed) {
      setSignOutUnavailable(true);
      return;
    }
    props.closeMenu();
    nav("/sign-in", { replace: true });
  };

  const showUsage = () => !isTakosEmbeddedRuntime() && !billingReadOnly() &&
    hasPlatformExtensionCapability("takosumi.web-billing.v1");
  const onUsage = () => location.pathname === "/account/usage" || location.pathname === "/account/billing";
  return (
    <div
      id={props.menuId}
      class="user-menu-pop"
      role="group"
      aria-label={t("shell.userMenu")}
    >
      <div class="user-menu-id">
        <div class="user-menu-name">{label()}</div>
        <Show when={session()?.displayName && session()?.email}>
          {(email) => <div class="user-menu-sub">{email()}</div>}
        </Show>
      </div>
      <a
        class="user-menu-item"
        href="/notifications"
        aria-current={location.pathname === "/notifications" ? "page" : undefined}
        aria-label={
          badge() > 0
            ? t("shell.notificationsAria", { n: badge() })
            : t("nav.notifications")
        }
        onClick={(event) =>
          props.closeMenu(
            location.pathname === "/notifications" || opensNewTab(event),
          )
        }
      >
        <Bell size={16} aria-hidden="true" />
        {t("nav.notifications")}
        <Show when={badge() > 0}>
          <span class="user-menu-count" aria-hidden="true">
            {badge() > 9 ? "9+" : badge()}
          </span>
        </Show>
      </a>
      <a
        class="user-menu-item"
        href="/account"
        aria-current={
          location.pathname === "/account" ||
          (location.pathname.startsWith("/account/") && !(showUsage() && onUsage()))
            ? "page"
            : undefined
        }
        onClick={(event) =>
          props.closeMenu(
            location.pathname === "/account" || opensNewTab(event),
          )
        }
      >
        <UserCircle2 size={16} aria-hidden="true" /> {t("nav.account")}
      </a>
      <Show when={showUsage()}>
        <a
          class="user-menu-item"
          href="/account/usage"
          aria-current={onUsage() ? "page" : undefined}
          onClick={event => props.closeMenu(onUsage() || opensNewTab(event))}
        >
          <ReceiptText size={16} aria-hidden="true" /> {t("nav.usage")}
        </a>
      </Show>
      <a
        class="user-menu-item"
        href={dashboardDocsHref()}
        target="_blank"
        rel="external noopener"
        onClick={() => props.closeMenu(true)}
      >
        <HelpCircle size={16} aria-hidden="true" /> {t("nav.docs")}
      </a>
      <div
        class="user-menu-lang"
        role="group"
        aria-label={t("shell.language")}
        aria-busy={localeLoadState() === "loading"}
      >
        <span class="user-menu-lang-label">{t("shell.language")}</span>
        <button
          type="button"
          class="user-menu-lang-btn"
          classList={{ active: locale() === "ja" }}
          lang="ja"
          aria-pressed={locale() === "ja"}
          aria-disabled={localeLoadState() === "loading" ? "true" : undefined}
          onClick={() => selectLocale("ja")}
        >
          日本語
        </button>
        <button
          type="button"
          class="user-menu-lang-btn"
          classList={{ active: locale() === "en" }}
          lang="en"
          aria-pressed={locale() === "en"}
          aria-disabled={localeLoadState() === "loading" ? "true" : undefined}
          onClick={() => selectLocale("en")}
        >
          English
        </button>
      </div>
      <Show when={localeLoadState() === "failed"}>
        <p class="user-menu-notice" role="alert">{t("shell.languageUnavailable")}</p>
      </Show>
      <div
        class="user-menu-lang"
        role="group"
        aria-label={t("shell.theme")}
      >
        <span class="user-menu-lang-label">{t("shell.theme")}</span>
        {(["system", "light", "dark"] as const).map((theme) => (
          <button
            type="button"
            class="user-menu-lang-btn"
            classList={{ active: themePreference() === theme }}
            aria-pressed={themePreference() === theme}
            onClick={() => setThemePreference(theme)}
          >
            {t(THEME_LABEL_KEY[theme])}
          </button>
        ))}
      </div>
      <div class="user-menu-divider" />
      <Show when={props.signingOut}>
        <p role="status">{t("account.signOut.pending")}</p>
      </Show>
      <Show when={signOutUnavailable()}>
        <p role="alert">{t("account.signOut.unavailable")}</p>
      </Show>
      <button
        class="user-menu-item"
        type="button"
        aria-disabled={props.signingOut ? "true" : undefined}
        aria-busy={props.signingOut ? "true" : undefined}
        onClick={signOut}
      >
        <LogOut size={16} aria-hidden="true" /> {t("shell.signOut")}
      </button>
    </div>
  );
}
