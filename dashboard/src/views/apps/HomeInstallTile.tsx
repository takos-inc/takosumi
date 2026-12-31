import "./HomeInstallTile.css";
import { createEffect, createMemo, createSignal, mapArray, on, onCleanup, Show, type Accessor, type JSX } from "solid-js";
import { AlertCircle, AlertTriangle } from "lucide-solid";
import { safeInstalledAppIcon } from "../../lib/safe-app-icon.ts";
import { routeModule } from "../../lib/route-module.ts";
import { useOpenActivity } from "../../lib/install-activity-link.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { installActivityLabel, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { locale } from "../../i18n/index.ts";
import AppFace from "../../components/AppFace.tsx";
import { listViewport, restoreListFocus } from "../../lib/list-return.ts";

const loadAppViewApi = routeModule(() => import("../../lib/control-api-app-view.ts"));

interface InstallFace {
  readonly laterPage?: boolean;
  readonly mayRead?: boolean;
  readonly label?: string;
  readonly iconUrl?: string;
}

export type HomeInstallation = VerifiedInstallActivity & { readonly iconUrl?: string };

/** Share one display value between search and the tile. Keep it only for
 * the lifetime of the verified receipt, independent of the search filter. */
export function createInstallTiles(
  rows: Accessor<readonly VerifiedInstallActivity[]>,
  faceFor: (capsuleId?: string) => InstallFace | undefined,
): Accessor<readonly HomeInstallation[]> {
  const tiles = mapArray(() => rows().map((item) => item.attemptId), (_, index) => {
    const activity = () => rows()[index()]!;
    const summary = createMemo(() => faceFor(activity()?.capsuleId));
    const target = createMemo(() => {
      const item = activity();
      if (!item?.capsuleId || !item.workspaceId || item.stage === "refreshing" || item.stage === "checking") return;
      return { capsuleId: item.capsuleId, workspaceId: item.workspaceId };
    }, undefined, {
      equals: (a, b) => a?.capsuleId === b?.capsuleId && a?.workspaceId === b?.workspaceId,
    });
    const [extra, setExtra] = createSignal<InstallFace>();
    createEffect(on(target, (identity) => {
      setExtra(undefined);
      if (!identity) return;
      // One read per receipt and target. A search changes the visible
      // rows, but must not restart the request or retire an active receipt.
      let request: AbortController | undefined;
      onCleanup(() => request?.abort());
      createEffect(() => {
        if (request || !summary()?.mayRead) return;
        const controller = new AbortController();
        request = controller;
        const sessionIsCurrent = currentSessionCheck();
        const isCurrent = () => !controller.signal.aborted && sessionIsCurrent() && target() === identity;
        void loadAppViewApi()
          .then(({ getCapsuleApp }) => {
            if (!isCurrent()) return undefined;
            return getCapsuleApp(identity.capsuleId, {
              workspaceId: identity.workspaceId, signal: controller.signal, isCurrent,
            });
          })
          .then((app) => {
            if (!app || !isCurrent() || app.applied !== false || !app.viewerRole) return;
            const name = app.displayName?.[locale()];
            setExtra({ label: typeof name === "string" ? name.trim() : undefined, iconUrl: safeInstalledAppIcon(app.iconUrl) });
          })
          .catch(() => { /* The verified receipt remains usable without the optional appearance. */ });
      });
    }));
    return () => {
      const item = activity();
      const face = summary()?.laterPage ? extra() : summary();
      return face ? { ...item, label: face.label || item.label, iconUrl: face.iconUrl } : item;
    };
  });
  return createMemo(() => tiles().map((tile) => tile()));
}

/** A pending tile has one destination, the attempt the person submitted. */
export default function HomeInstallTile(props: {
  readonly activity: HomeInstallation;
  readonly position: JSX.CSSProperties;
}) {
  const openActivity = useOpenActivity("home");
  const name = () => props.activity.label;
  const stage = () => props.activity.stage;
  const isReview = () => stage() === "review";
  const isFailed = () => stage() === "failed";
  const needsAttention = () => isReview() || isFailed();
  const shortStatus = () => {
    if (stage() === "checking") return locale() === "ja" ? "受付確認中" : "Checking";
    if (stage() === "refreshing") return installActivityLabel("refreshing", locale());
    if (stage() === "preparing") return locale() === "ja" ? "準備中" : "Preparing";
    if (stage() === "setup") return installActivityLabel("setup", locale());
    if (stage() === "review") return locale() === "ja" ? "確認が必要" : "Needs review";
    if (stage() === "failed") return locale() === "ja" ? "要確認" : "Check status";
    return locale() === "ja" ? "インストール中" : "Installing";
  };
  let link!: HTMLAnchorElement;
  let focusPosition: { readonly x: number; readonly y: number; readonly visible: boolean } | undefined;
  const rememberFocus = () => {
    const viewport = listViewport(link);
    const rect = link.getBoundingClientRect();
    focusPosition = {
      x: window.scrollX,
      y: window.scrollY,
      visible: rect.top >= viewport.top && rect.bottom <= viewport.bottom,
    };
  };
  onCleanup(() => {
    const focusedAt = focusPosition;
    if (document.activeElement !== link || !focusedAt?.visible) return;
    const grid = link.closest("ul");
    const id = link.dataset.installingCapsule;
    if (!grid || !id) return;
    // Transfer focus only to this app in the same grid. Never take it
    // back from someone who has moved on to a different control.
    queueMicrotask(() => {
      if (!grid.isConnected || document.activeElement !== document.body ||
        window.scrollX !== focusedAt.x || window.scrollY !== focusedAt.y) return;
      const tile = grid.querySelector<HTMLElement>('[data-capsule-id="' + CSS.escape(id) + '"] .av-tile');
      if (tile) restoreListFocus(tile);
    });
  });
  return (
    <li style={props.position} data-testid="home-install-activity" data-capsule-id={props.activity.capsuleId}>
      <a ref={link} onFocus={rememberFocus} class="av-tile av-install-tile" href={props.activity.href} data-installing-capsule={props.activity.capsuleId}
        onClick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          event.preventDefault();
          openActivity(props.activity, name(), props.activity.iconUrl, event.currentTarget.getBoundingClientRect().top);
        }}
        aria-label={name() + " · " + installActivityLabel(stage(), locale())}>
        <span class="av-tile-face">
          <AppFace
            name={name()}
            iconUrl={props.activity.iconUrl}
            class="av-tile-icon"
            imageFrameClass="av-tile-icon-image"
            imageClass="av-tile-image"
            monogramFrameClass="av-tile-k-default"
            monogramClass="av-tile-mono"
          />
          <Show
            when={!needsAttention()}
            fallback={
              <span class="av-install-attention" data-stage={stage()} aria-hidden="true">
                <Show when={isFailed()} fallback={<AlertTriangle size={12} />}>
                  <AlertCircle size={12} />
                </Show>
              </span>
            }
          >
            <Show when={stage() !== "setup"}>
              <span class="av-install-indicator" aria-hidden="true" />
            </Show>
          </Show>
        </span>
        <span class="av-tile-label">
          <span class="av-tile-name">{name()}</span>
          <span
            class="av-tile-state"
            classList={{ "av-tile-state-warn": isReview(), "av-tile-state-alert": isFailed() }}
            role="status"
          >
            {shortStatus()}
          </span>
        </span>
      </a>
    </li>
  );
}
