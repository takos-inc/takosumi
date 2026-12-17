/**
 * Quiet TopBar menu trigger. The popover body, its icons, notification feed,
 * and styles live in lazy `./UserMenuPopover.tsx`, preloaded on pointer/focus/
 * touch intent so opening feels instantaneous while every signed-in route stays
 * slim on cold load.
 */
import {
  createSignal,
  createUniqueId,
  ErrorBoundary,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from "solid-js";
import { Menu } from "lucide-solid";
import { t } from "../../../../i18n/index.ts";
import { isImeComposing } from "../../../../lib/ime.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../../../../lib/chunk-reload.ts";
import { createOfflineState, OfflineRouteError } from "../../../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../../../lib/route-module.ts";

const UserMenuPopover = lazy(
  routeModule(() => import("./UserMenuPopover.tsx")),
);

function UserMenuPopoverError(props: {
  readonly err: unknown;
  readonly menuId: string;
  readonly reset: () => void;
  readonly onClose: () => void;
  readonly onMount?: () => void;
}) {
  const unrequested = props.err instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.err)) || isLikelyStaleAssetError(props.err));
  const offline = createOfflineState();
  if (!unrequested) {
    console.error("[dashboard] User menu load error", props.err);
  }
  onMount(() => {
    props.onMount?.();
  });
  onCleanup(() => {
    if (staleAsset) cancelDashboardRecovery(props.err);
  });

  return (
    <div
      id={props.menuId}
      class="user-menu-pop user-menu-fallback"
      role="group"
      aria-label={t("shell.userMenu")}
    >
      <p class="user-menu-fallback-message" role="alert">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : staleAsset
            ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")
            : t("error.generic")}
      </p>
      <div class="user-menu-fallback-actions">
        <Show when={unrequested || !staleAsset}>
          <button
            type="button"
            class="tg-btn tg-btn-secondary tg-btn-sm"
            disabled={unrequested && offline()}
            onClick={() => {
              if (unrequested && offline()) return;
              props.reset();
            }}
          >
            {t("errorBoundary.tryAgain")}
          </button>
        </Show>
        <Show when={staleAsset}>
          <button
            type="button"
            class="tg-btn tg-btn-secondary tg-btn-sm"
            disabled={offline() || checkingDashboardAsset(props.err)}
            aria-busy={checkingDashboardAsset(props.err) ? "true" : undefined}
            onClick={() => reloadDashboard(props.err)}
          >
            {t("errorBoundary.reload")}
          </button>
        </Show>
        <button
          type="button"
          class="tg-btn tg-btn-ghost tg-btn-sm"
          onClick={props.onClose}
        >
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}

export default function UserMenu() {
  const [open, setOpen] = createSignal(false);
  const [signingOut, setSigningOut] = createSignal(false);
  const menuId = createUniqueId();
  let containerRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;
  let retryFocusPending = false;
  let disposed = false;

  onCleanup(() => {
    disposed = true;
    retryFocusPending = false;
  });

  const preloadPopover = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void UserMenuPopover.preload().catch(() => {});
  };

  const closeMenu = (restoreFocus = false) => {
    retryFocusPending = false;
    setOpen(false);
    if (restoreFocus) triggerRef?.focus();
  };

  const retryPopover = (reset: () => void) => {
    const hadFocus =
      typeof document !== "undefined" &&
      Boolean(containerRef?.contains(document.activeElement));
    if (hadFocus) {
      retryFocusPending = true;
      // Keep focus on the menu trigger while reloading so removing the Try again
      // button never triggers onFocusOut collapse or drops focus to <body>.
      triggerRef?.focus({ preventScroll: true });
    } else {
      retryFocusPending = false;
    }
    reset();
  };

  const handlePopoverMount = () => {
    if (!retryFocusPending) return;
    retryFocusPending = false;
    queueMicrotask(() => {
      if (disposed || !open() || !containerRef || typeof document === "undefined") return;
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        !containerRef.contains(active)
      ) {
        return;
      }
      const popover = document.getElementById(menuId);
      const firstInteractive = popover?.querySelector<HTMLElement>(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (firstInteractive?.isConnected) {
        firstInteractive.focus({ preventScroll: true });
      } else if (triggerRef?.isConnected) {
        triggerRef.focus({ preventScroll: true });
      }
    });
  };

  const handleErrorMount = () => {
    retryFocusPending = false;
  };

  const toggleMenu = () => {
    if (signingOut()) return;
    if (open()) {
      closeMenu();
      return;
    }
    setOpen(true);
  };

  onMount(() => {
    const onDocClick = (e: MouseEvent) => {
      if (!containerRef) return;
      // Check composedPath first: activating a control inside the popover
      // (such as ErrorBoundary "Try again") can detach e.target before the
      // same click event reaches document.
      if (
        (typeof e.composedPath === "function" && e.composedPath().includes(containerRef)) ||
        containerRef.contains(e.target as Node)
      ) {
        return;
      }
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
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    });
  });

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
        onPointerEnter={preloadPopover}
        onFocus={preloadPopover}
        onTouchStart={preloadPopover}
        onClick={toggleMenu}
      >
        <span class="topbar-user-label">{t("shell.menu")}</span>
        <Menu class="topbar-user-icon" size={20} aria-hidden="true" />
      </button>
      <Show when={open()}>
        <ErrorBoundary
          fallback={(err, reset) => (
            <UserMenuPopoverError
              err={err}
              menuId={menuId}
              reset={() => retryPopover(reset)}
              onClose={() => closeMenu(true)}
              onMount={handleErrorMount}
            />
          )}
        >
          <Suspense
            fallback={
              <div
                id={menuId}
                class="user-menu-pop user-menu-fallback"
                role="group"
                aria-label={t("shell.userMenu")}
              >
                <p class="user-menu-fallback-message" role="status">
                  {t("common.loading")}
                </p>
              </div>
            }
          >
            <UserMenuPopover
              menuId={menuId}
              signingOut={signingOut()}
              onSigningOutChange={setSigningOut}
              closeMenu={closeMenu}
              onMount={handlePopoverMount}
            />
          </Suspense>
        </ErrorBoundary>
      </Show>
    </div>
  );
}
