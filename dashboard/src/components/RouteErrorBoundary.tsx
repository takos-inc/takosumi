/**
 * Per-page error boundary inside the authenticated shell.
 *
 * The root ErrorBoundary (index.tsx) wraps the whole Router, so before this one
 * existed a single uncaught render error on any screen replaced the ENTIRE app
 * — sidebar, top bar and tabs included — with a reload card, and nothing short
 * of a full reload (which often re-threw the same error) got the user out.
 * This boundary sits around the page content only: the chrome stays usable,
 * navigating to another page clears the error, and Retry re-mounts the page.
 * Views still own their inline load-failure states; this is the backstop.
 */
import {
  createEffect,
  ErrorBoundary as SolidErrorBoundary,
  type JSX,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import { useLocation } from "@solidjs/router";
import { AlertCircle, Wifi, WifiOff } from "lucide-solid";
import { Button, EmptyState } from "./ui/index.ts";
import { cancelDashboardRecovery, checkingDashboardAsset, reloadDashboard, reloadForStaleAsset } from "../lib/chunk-reload.ts";
import { replacementEntryAvailable } from "../lib/retired-route-entry.ts";
import { failedRouteModule } from "../lib/route-module.ts";
import { createOfflineState, OfflineRouteError } from "../lib/offline.ts";
import { t } from "../i18n/index.ts";

function RouteErrorFallback(props: {
  readonly error: unknown;
  readonly reset: () => void;
  readonly restoreFocusOnMount: boolean;
  readonly onRetryStart: () => void;
  readonly onRetryResolved: () => void;
}): JSX.Element {
  const location = useLocation();
  let tryAgainRef: HTMLButtonElement | undefined;
  let fallbackEl: HTMLDivElement | undefined;
  // Failed lazy imports reach this boundary before the window listeners.
  // A recovered asset or a verified new dashboard entry may reopen the route
  // once. Otherwise keep Reload available without discarding the shell.
  const unrequested = props.error instanceof OfflineRouteError;
  const interrupted = Boolean(failedRouteModule(props.error));
  const offline = createOfflineState();
  if (interrupted) onCleanup(() => cancelDashboardRecovery(props.error));
  if (props.restoreFocusOnMount) {
    onMount(() => {
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          (tryAgainRef?.isConnected && !tryAgainRef.disabled ? tryAgainRef : undefined) ??
          fallbackEl?.closest<HTMLElement>("main");
        target?.focus({ preventScroll: true });
      });
    });
  }
  // Commit the destination URL first. Reloading during render can reopen
  // the previous screen, or cancel the navigation the user just requested.
  // Only a known preload can be verified. Without one keep the current
  // document usable and leave the explicit reload to the person.
  if (interrupted && !offline()) {
    const frame = requestAnimationFrame(() => reloadForStaleAsset(props.error, replacementEntryAvailable));
    onCleanup(() => cancelAnimationFrame(frame));
  }
  // Leaving the broken page must not strand the user on its error card.
  createEffect(
    on(
      () => `${location.pathname}${location.search}`,
      () => props.reset(),
      { defer: true },
    ),
  );
  return (
    <div ref={fallbackEl} role="alert" classList={{ "route-offline": unrequested }}>
      <EmptyState
        headingLevel={1}
        icon={unrequested
          ? offline() ? <WifiOff size={28} /> : <Wifi size={28} />
          : <AlertCircle size={28} />}
        title={unrequested
          ? t(offline() ? "errorBoundary.offlineTitle" : "errorBoundary.routeReconnected")
          : t("errorBoundary.routeTitle")}
        message={unrequested ? undefined : t(offline() ? "errorBoundary.routeOffline"
          : interrupted ? "errorBoundary.routeInterrupted" : "errorBoundary.routeBody")}
        action={
          <>
            {!interrupted && (
              <Button
                ref={tryAgainRef}
                type="button"
                variant="primary"
                disabled={unrequested && offline()}
                onClick={(event) => {
                  const main = event.currentTarget.closest("main");
                  const hadFocus = document.activeElement === event.currentTarget;
                  if (!unrequested && hadFocus) props.onRetryStart();
                  props.reset();
                  if (unrequested) {
                    main?.focus({ preventScroll: true });
                    window.scrollTo(0, 0);
                  } else if (hadFocus) {
                    queueMicrotask(() => {
                      props.onRetryResolved();
                      const active = document.activeElement;
                      if (
                        active &&
                        active !== document.body &&
                        active !== document.documentElement
                      ) {
                        return;
                      }
                      main?.focus({ preventScroll: true });
                    });
                  }
                }}
              >
                {t("errorBoundary.tryAgain")}
              </Button>
            )}
            {!unrequested && (
              <Button
                type="button"
                variant={interrupted ? "primary" : "secondary"}
                busy={checkingDashboardAsset(props.error)}
                disabled={offline()}
                onClick={() => reloadDashboard(props.error)}
              >
                {t("errorBoundary.reload")}
              </Button>
            )}
          </>
        }
      />
    </div>
  );
}

export default function RouteErrorBoundary(props: {
  readonly children: JSX.Element;
}): JSX.Element {
  let pendingRetryFocus = false;
  return (
    <SolidErrorBoundary
      fallback={(error, reset) => {
        const restoreFocusOnMount = pendingRetryFocus;
        pendingRetryFocus = false;
        // Diagnostics only; the visible copy stays generic.
        if (!(error instanceof OfflineRouteError)) console.error("[dashboard] Page render error", error);
        return (
          <RouteErrorFallback
            error={error}
            reset={reset}
            restoreFocusOnMount={restoreFocusOnMount}
            onRetryStart={() => {
              pendingRetryFocus = true;
            }}
            onRetryResolved={() => {
              pendingRetryFocus = false;
            }}
          />
        );
      }}
    >
      {props.children}
    </SolidErrorBoundary>
  );
}
