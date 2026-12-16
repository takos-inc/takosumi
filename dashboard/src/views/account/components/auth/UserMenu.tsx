/**
 * Quiet TopBar menu: notifications, account, docs, language, theme and
 * sign-out. The notification feed is read only while this menu is open.
 */
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import { Bell, HelpCircle, LogOut, Menu, UserCircle2 } from "lucide-solid";
import {
  onSessionChange,
  readSession,
  signOutSession,
  type SessionRecord,
} from "../../lib/session.ts";
import { locale, localeLoadState, setLocale, t } from "../../../../i18n/index.ts";
import type { MessageKey } from "../../../../i18n/index.ts";
import {
  setThemePreference,
  themePreference,
  type ThemePreference,
} from "../../../../lib/theme.ts";
import { isImeComposing } from "../../../../lib/ime.ts";
import { dashboardDocsHref } from "../../../../lib/runtime-capabilities.ts";
import { appOwnershipAvailable } from "../../../../lib/control-api.ts";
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

export default function UserMenu() {
  const [open, setOpen] = createSignal(false);
  const [session, setSession] = createSignal<SessionRecord | null>(null);
  const [signingOut, setSigningOut] = createSignal(false);
  const [signOutUnavailable, setSignOutUnavailable] = createSignal(false);
  const nav = useNavigate();
  const location = useLocation();
  const menuId = createUniqueId();
  let containerRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;

  // Ownership detection and notification module/feed loading begin only after
  // the person opens the menu. Ordinary page navigation does not pay for
  // notification code or API reads.
  const [personalApps] = createResource(
    () => (open() ? true : null),
    () => appOwnershipAvailable(),
  );
  const [notificationsMod, setNotificationsMod] = createSignal(
    cachedNotificationsModule,
  );
  const personalAppsReady = () => readyOrUndefined(personalApps);
  const appNotifications = () => !personalApps.error && personalAppsReady() === true;
  const legacyNotifications = () => !personalApps.error && personalAppsReady() === false;
  createEffect(() => {
    if (!open() || notificationsMod()) return;
    void loadNotificationsModule()
      .then((mod) => setNotificationsMod(() => mod))
      .catch(() => {});
  });
  createEffect(() => {
    if (!open()) return;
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

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    setSignOutUnavailable(false);
    if (restoreFocus) triggerRef?.focus();
  };

  const toggleMenu = () => {
    if (signingOut()) return;
    if (open()) {
      closeMenu();
      return;
    }
    setSignOutUnavailable(false);
    setOpen(true);
  };

  const selectLocale = (next: "ja" | "en") => {
    if (localeLoadState() === "loading") return;
    void setLocale(next);
  };

  onMount(() => {
    // The first readSession() often returns null while /session/me is still
    // inflight; subscribe so displayName/email fill in once it resolves.
    setSession(readSession());
    const unsubscribe = onSessionChange(setSession);
    const onDocClick = (e: MouseEvent) => {
      if (!containerRef) return;
      if (containerRef.contains(e.target as Node)) return;
      if (!open() || signingOut()) return;
      // Check before closing: removing the popup drops focus to <body> when
      // the click landed on a non-focusable surface.
      const focusWasInside = containerRef.contains(document.activeElement);
      closeMenu(focusWasInside);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeComposing(e) && open()) {
        e.preventDefault();
        e.stopPropagation();
        if (signingOut()) return;
        closeMenu(true);
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      unsubscribe();
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    });
  });

  const label = () => {
    const s = session();
    if (!s) return "-";
    return s.displayName ?? s.email ?? t("nav.account");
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
    closeMenu();
    nav("/sign-in", { replace: true });
  };

  return (
    <div
      class="user-menu"
      ref={containerRef}
      onFocusOut={(e) => {
        if (!open() || signingOut() || !containerRef) return;
        const next = e.relatedTarget as Node | null;
        if (next && !containerRef.contains(next)) closeMenu();
      }}
    >
      <button
        type="button"
        class="topbar-user"
        aria-label={t("shell.userMenu")}
        // No haspopup hint: the popup is a role="group" of links/controls,
        // not a role="menu"; aria-expanded alone matches the real semantics.
        aria-expanded={open()}
        aria-controls={open() ? menuId : undefined}
        ref={triggerRef}
        onClick={toggleMenu}
      >
        <span class="topbar-user-label">{t("shell.menu")}</span>
        <Menu class="topbar-user-icon" size={20} aria-hidden="true" />
      </button>
      <Show when={open()}>
        <div
          id={menuId}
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
            onClick={() => closeMenu(location.pathname === "/notifications")}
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
              location.pathname.startsWith("/account/")
                ? "page"
                : undefined
            }
            onClick={() => closeMenu(location.pathname === "/account")}
          >
            <UserCircle2 size={16} aria-hidden="true" /> {t("nav.account")}
          </a>
          <a
            class="user-menu-item"
            href={dashboardDocsHref()}
            target="_blank"
            rel="external noopener"
            onClick={() => closeMenu(true)}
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
          <Show when={signingOut()}>
            <p role="status">{t("account.signOut.pending")}</p>
          </Show>
          <Show when={signOutUnavailable()}>
            <p role="alert">{t("account.signOut.unavailable")}</p>
          </Show>
          <button
            class="user-menu-item"
            type="button"
            aria-disabled={signingOut() ? "true" : undefined}
            aria-busy={signingOut() ? "true" : undefined}
            onClick={signOut}
          >
            <LogOut size={16} aria-hidden="true" /> {t("shell.signOut")}
          </button>
        </div>
      </Show>
    </div>
  );
}
