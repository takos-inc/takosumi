import { createMemo, createResource, createSignal, onCleanup, Show, untrack, type JSX } from "solid-js";
import { Button } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import type { AppPageSection } from "../../lib/app-links.ts";
import { cancelDashboardRecovery, checkingDashboardAsset, reloadDashboard } from "../../lib/chunk-reload.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";

type PaneLoader = () => Promise<unknown>;
export type PaneLoaders = Partial<Record<AppPageSection, PaneLoader>>;

/** Code readiness stays separate from the app's data and permission checks.
 * The same form serves both settings and connections, so remember its loader
 * once even when a person switches between the two. */
export function createAppPaneLoading(
  appPanePreloads: PaneLoaders,
  activeSection: () => AppPageSection | undefined,
  ownsPage: () => boolean,
  hasSettingsDraft: () => boolean,
) {
  // Start the selected panel's code and reads together, but do not request
  // a new panel offline. In particular, a failed dynamic import can stay
  // rejected for the rest of the document's lifetime.
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const [paneAttempt, setPaneAttempt] = createSignal(0);
  const [loadedPanes, setLoadedPanes] = createSignal<ReadonlySet<PaneLoader>>(new Set());
  const paneLoaded = (section: AppPageSection) => {
    const load = appPanePreloads[section];
    return !load || loadedPanes().has(load);
  };
  const requestedSection = createMemo(() => {
    paneAttempt();
    const section = activeSection();
    return section && !untrack(() => paneLoaded(section)) && navigator.onLine === false ? undefined : section;
  });
  const paneRequest = createMemo<{ readonly load: PaneLoader; readonly attempt: number } | undefined>(
    (previous) => {
      const attempt = paneAttempt();
      const section = requestedSection();
      const load = section && appPanePreloads[section];
      if (!load || untrack(() => loadedPanes().has(load))) return undefined;
      return previous?.load === load && previous.attempt === attempt ? previous : { load, attempt };
    },
  );
  const [paneCode] = createResource(
    paneRequest,
    async ({ load }) => {
      await load();
      // Remember only code readiness. A late import must not select a pane,
      // steal focus, or dispose the drafts already mounted in other panes.
      if (disposed) return;
      setLoadedPanes((seen) => seen.has(load) ? seen : new Set(seen).add(load));
    },
  );
  const waitingForCode = () => {
    const section = activeSection();
    return section && !paneLoaded(section) ? section : undefined;
  };
  const paneFailure = (): "offline" | "interrupted" | undefined => {
    if (!requestedSection()) return "offline";
    if (paneCode.loading) return undefined;
    if (paneCode.error instanceof OfflineRouteError) return "offline";
    return paneCode.error ? "interrupted" : undefined;
  };
  const paneStatus = (section: AppPageSection, loading: JSX.Element) => (
    <Show when={paneFailure()} keyed fallback={loading}>
      {(issue) => (
        <PaneNotice
          issue={issue}
          error={paneCode.error}
          hasDraft={hasSettingsDraft()}
          current={() => ownsPage() && waitingForCode() === section}
          retry={() => {
            document.getElementById(`${section}-title`)?.focus({ preventScroll: true });
            setPaneAttempt((value) => value + 1);
          }}
        />
      )}
    </Show>
  );
  const focusPaneReady = () => {
    const section = waitingForCode();
    // Settings and connections own a heading outside the lazy form.
    return !section || section === "settings" || section === "connections" || !!paneFailure();
  };
  return { paneLoaded, requestedSection, waitingForCode, focusPaneReady, paneStatus };
}

/** A failed optional section must not unmount the app or its other drafts. */
function PaneNotice(props: {
  readonly issue: "offline" | "interrupted";
  readonly error: unknown;
  readonly hasDraft: boolean;
  readonly current: () => boolean;
  readonly retry: () => void;
}) {
  const offline = createOfflineState();
  const canRetry = () => props.issue === "offline";
  const { confirm } = useConfirmDialog();
  const lifetime = new AbortController();
  const error = props.error;
  onCleanup(() => {
    lifetime.abort();
    cancelDashboardRecovery(error);
  });
  const recover = async () => {
    if (offline() || !props.current()) return;
    if (canRetry()) {
      props.retry();
      return;
    }
    // A module the browser has already rejected needs a new document.
    // This leaves the SPA, so its normal draft guard would not run.
    if (props.hasDraft && !await confirm({
      title: t("app.settings.leaveConfirm.title"),
      message: t("app.settings.leaveConfirm.body"),
      confirmText: t("errorBoundary.reload"),
      cancelText: t("common.cancel"),
      signal: lifetime.signal,
    })) return;
    if (!lifetime.signal.aborted && props.current() && !offline()) reloadDashboard(error);
  };
  return (
    <div data-testid="app-pane-interrupted">
      <p class="ap-muted" role="status">
        {t(offline() ? "errorBoundary.routeOffline" :
          canRetry() ? "errorBoundary.routeReconnected" : "errorBoundary.routeInterrupted")}
      </p>
      <Button
        type="button"
        variant="secondary"
        busy={checkingDashboardAsset(error)}
        disabled={offline()}
        onClick={() => void recover()}
      >
        {t(canRetry() ? "errorBoundary.tryAgain" : "errorBoundary.reload")}
      </Button>
    </div>
  );
}
