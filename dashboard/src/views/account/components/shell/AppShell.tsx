import { createEffect, createUniqueId, ErrorBoundary, type JSX, lazy, on, onCleanup, onMount, Show, Suspense } from "solid-js";
import { A, useIsRouting, useLocation } from "@solidjs/router";
import { createTabBrowse, TabBrowseContext } from "../../../../lib/tab-browse.ts";
import {
  cancelConfirmDialog,
  hasPendingConfirm,
  useConfirmDialogActions,
  useConfirmDialogState,
} from "../../../../lib/confirm-dialog.ts";
import { routeModule } from "../../../../lib/route-module.ts";
import TopBar from "./TopBar.tsx";
import MobileTabs from "./MobileTabs.tsx";
import { StartupStatus } from "../../../../components/StartupStatus.tsx";
import RouteErrorBoundary from "../../../../components/RouteErrorBoundary.tsx";
import { Spinner } from "../../../../components/ui/index.ts";
import { t, type MessageKey } from "../../../../i18n/index.ts";
import { GIT_INSTALL_ENTRY } from "../../../../lib/app-url.ts";
// Dashboard design system (tokens → base → components → components-app → auth-panel → shell → views).
// Imported once here so every screen wrapped in <AppShell> gets the styles even
// when the dashboard is consumed via the in-process takos-web alias.
import "../../../../styles/tokens.css";
import "../../../../styles/base.css";
import "../../../../styles/components.css";
import "../../../../styles/components-app.css";
import "../../../../styles/auth-panel.css";
import "../../../../styles/shell.css";
import "../../../../styles/views.css";

interface Props {
  children: JSX.Element;
}

// Keep the modal overlay, its stylesheet, and modal-dialog/modal-inert helpers
// out of cold signed-in route loads until a user opens a confirmation.
const ConfirmDialogRenderer = lazy(
  routeModule(() => import("../../../../components/ConfirmDialogRenderer.tsx")),
);

/**
 * Zero-extra-import synchronous confirmation modal shown only when lazy
 * `ConfirmDialogRenderer` fails to load (offline or post-deploy stale chunk).
 * Ensures dirty-form reload, dirty-navigation leave, and destructive confirms
 * never deadlock or silently resolve to `false`.
 */
function ConfirmDialogFallback() {
  const state = useConfirmDialogState();
  const { handleConfirm, handleCancel } = useConfirmDialogActions();
  const titleId = createUniqueId();
  const messageId = createUniqueId();
  let dialogRef: HTMLDivElement | undefined;
  let cancelRef: HTMLButtonElement | undefined;
  let confirmRef: HTMLButtonElement | undefined;

  onMount(() => {
    const previousFocus =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    let closed = false;
    queueMicrotask(() => {
      if (!closed) (cancelRef ?? dialogRef)?.focus({ preventScroll: true });
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        handleCancel();
        return;
      }
      if (event.key !== "Tab") return;
      const first = cancelRef;
      const last = confirmRef;
      if (!first || !last) {
        event.preventDefault();
        dialogRef?.focus({ preventScroll: true });
        return;
      }
      const active = document.activeElement;
      if (active !== first && active !== last) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("keydown", onKeyDown, true);
    }
    onCleanup(() => {
      closed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("keydown", onKeyDown, true);
      }
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    });
  });

  return (
    <Show when={state().isOpen}>
      <div
        class="tg-modal-backdrop"
        data-testid="confirm-dialog-fallback"
        style={{
          position: "fixed",
          inset: "0",
          "z-index": "var(--tg-z-overlay, 1000)",
          display: "flex",
          "align-items": "safe center",
          "justify-content": "center",
          "overflow-y": "auto",
          padding: "1rem",
          background: "rgba(0, 0, 0, 0.6)",
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) handleCancel();
        }}
      >
        <div
          class="tg-modal"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={messageId}
          tabindex="-1"
          ref={dialogRef}
          style={{
            width: "100%",
            "max-width": "26rem",
            display: "grid",
            gap: "1rem",
            padding: "1.5rem",
            background: "var(--tg-bg-elev)",
            color: "var(--tg-fg)",
            border: "1px solid var(--tg-line)",
            "border-radius": "var(--tg-r-lg)",
            "box-shadow": "var(--tg-shadow-lg)",
          }}
        >
          <h2
            id={titleId}
            style={{
              margin: "0",
              "font-size": "1.0625rem",
              "font-weight": "600",
              "line-height": "1.35",
              "overflow-wrap": "break-word",
            }}
          >
            {state().title}
          </h2>
          <p
            id={messageId}
            style={{
              margin: "0",
              "max-height": "16rem",
              "overflow-y": "auto",
              "font-size": "0.875rem",
              "line-height": "1.5",
              "white-space": "pre-line",
              "overflow-wrap": "anywhere",
              color: "var(--tg-fg-muted)",
            }}
          >
            {state().message}
          </p>
          <div
            style={{
              display: "flex",
              "flex-wrap": "wrap",
              "justify-content": "flex-end",
              gap: "0.75rem",
            }}
          >
            <button
              type="button"
              class="tg-btn tg-btn-secondary"
              ref={cancelRef}
              onClick={() => handleCancel()}
            >
              {state().cancelText || t("common.cancel")}
            </button>
            <button
              type="button"
              class="tg-btn"
              classList={{
                "tg-btn-danger": Boolean(state().danger),
                "tg-btn-primary": !state().danger,
              }}
              ref={confirmRef}
              onClick={() => handleConfirm()}
            >
              {state().confirmText || t("common.ok")}
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}

const loadingPageTitles = new Map<string, MessageKey>([
  ["", "nav.home"],
  ["new", "nav.store"],
  ["apps", "app.pageTitle"],
  ["runs", "run.title.other"],
  ["run-groups", "runGroup.title"],
  ["account", "nav.account"],
  ["connections", "nav.connections"],
  ["notifications", "nav.notifications"],
]);

const INSTALL_ATTEMPT_PARAM = "installPlan";
const CHOOSE_STORE_CONFIGURATION_PARAM = "chooseConfiguration";

/**
 * Mirrors `installPageIdentity` in `views/new/install-route.ts` locally
 * without importing `/new` URL helpers so `ShellLayout` keeps install-attempt
 * chunks out of startup loads.
 */
function installPageIdentity(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete(CHOOSE_STORE_CONFIGURATION_PARAM);
  params.delete(INSTALL_ATTEMPT_PARAM);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/**
 * Desktop destinations and account controls share the header. Phones use bottom tabs.
 */
export default function AppShell(props: Props) {
  const location = useLocation();
  const browse = createTabBrowse();
  const loadingPageTitle = () =>
    location.pathname + location.search === GIT_INSTALL_ENTRY
      ? "installStore.fromGit"
      : loadingPageTitles.get(location.pathname.split("/")[1] ?? "");
  // True while a navigation is resolving — including the download of a lazy
  // route chunk (e.g. the heavy /new screen) and any route data. Without a
  // signal here, SolidRouter keeps the PREVIOUS page on screen during that load
  // while the URL and the path-derived header title already flip, so a slow
  // load looks frozen ("only the title changed to 追加, the store is still
  // there"). The progress bar makes the transition visible.
  const isRouting = useIsRouting();
  let mainRef: HTMLElement | undefined;
  // On SPA navigation, move focus to the content well so keyboard/AT users
  // land on the new page instead of staying on the old nav control.
  //
  // Keyed on the page, NOT the raw pathname: アカウント keeps its sections in
  // the trailing segment (`/account/:section`), and throwing focus out of the
  // section list on every click made it unusable by keyboard. An app's page
  // keeps its sections in the fragment (`/apps/:id#settings`), which never
  // changes the pathname. It also waits for the routing transition to settle
  // — `location.pathname` flips as soon as the URL commits, which on a slow
  // lazy route meant focusing <main> while it still held the PREVIOUS page.
  const pageKey = () => {
    const segments = location.pathname.split("/").filter(Boolean);
    if (segments[0] === "account") return "account";
    if (segments[0] === "new") return installPageIdentity(location.pathname, location.search);
    return location.pathname;
  };
  let lastSettledPage = pageKey();
  createEffect(
    on(
      () => [pageKey(), isRouting()] as const,
      ([key, routing]) => {
        if (routing || key === lastSettledPage) return;
        lastSettledPage = key;
        // The router already positions the new page. Focusing a tall main
        // can otherwise scroll its heading behind the sticky header.
        mainRef?.focus({ preventScroll: true });
      },
      { defer: true },
    ),
  );
  createEffect(
    on(
      () => `${location.pathname}${location.search}${location.hash}`,
      () => {
        if (hasPendingConfirm()) cancelConfirmDialog();
      },
      { defer: true },
    ),
  );
  onCleanup(() => {
    cancelConfirmDialog();
  });
  return (
    <div class="app-shell">
      {/* The router intercepts same-origin anchors and only scrolls the hash
          target, so the browser's native "focus the fragment" never ran — the
          skip link moved the viewport but not focus, and the next Tab walked
          straight back into the sidebar. */}
      <a
        href="#main"
        class="skip-link"
        onClick={(event) => {
          event.preventDefault();
          mainRef?.focus();
          mainRef?.scrollIntoView();
        }}
      >
        {t("shell.skipToContent")}
      </a>
      <TopBar />
      <div class="app-shell-main">
        <div
          class="route-progress"
          classList={{ active: isRouting() }}
          aria-hidden="true"
        />
        <main
          class="app-shell-content"
          classList={{ routing: isRouting() }}
          id="main"
          tabindex="-1"
          ref={mainRef}
        >
          {/* A Suspense boundary here is load-bearing: it turns route changes
              into real transitions. Without it, navigating to a not-yet-loaded
              lazy route (e.g. /new from the store) commits the URL immediately
              and blanks the content until the chunk arrives, so the header title
              flips to "追加" over a still-store body. With it, the current page
              stays intact until the next one is ready, then swaps atomically —
              and `useIsRouting()` above drives the progress bar meanwhile. The
              fallback only shows on a direct/first load with no page to keep. */}
          {/* Errors stop at the page: the chrome around it stays usable and
              navigating away clears the error (see RouteErrorBoundary). */}
          <RouteErrorBoundary>
            <Suspense
              fallback={
                <div class="route-loading" data-route-pending>
                  <Show when={loadingPageTitle()}>{(key) => <h1 class="tg-page-title">{t(key())}</h1>}</Show>
                  <StartupStatus>
                    <p role="status"><Spinner decorative size={18} />{t("common.loading")}</p>
                  </StartupStatus>
                </div>
              }
            >
              <TabBrowseContext.Provider value={browse}>
                {props.children}
              </TabBrowseContext.Provider>
            </Suspense>
          </RouteErrorBoundary>
        </main>
        <footer class="app-shell-footer">
          <nav class="app-shell-footer-links" aria-label={t("legal.policiesNav")}>
            <A href="/legal/terms-of-service">{t("auth.termsOfService")}</A>
            <A href="/legal/privacy-policy">{t("auth.privacyPolicy")}</A>
            <A href="/support">{t("auth.support")}</A>
          </nav>
        </footer>
      </div>
      <MobileTabs />
      <Show when={hasPendingConfirm()}>
        <ErrorBoundary
          fallback={(error) => {
            console.error("[dashboard] ConfirmDialogRenderer load error", error);
            return <ConfirmDialogFallback />;
          }}
        >
          <Suspense>
            <ConfirmDialogRenderer />
          </Suspense>
        </ErrorBoundary>
      </Show>
    </div>
  );
}
