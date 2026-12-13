import { onCleanup, Show, type JSX } from "solid-js";
import { installActivityLabel, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { locale } from "../../i18n/index.ts";
import AppFace from "../../components/AppFace.tsx";
import { listViewport, restoreListFocus } from "../../lib/list-return.ts";

export interface InstallFace {
  readonly label?: string;
  readonly iconUrl?: string;
}

/** A pending tile has one destination, the attempt the person submitted. */
export default function HomeInstallTile(props: {
  readonly activity: VerifiedInstallActivity;
  readonly face?: InstallFace;
  readonly position: JSX.CSSProperties;
}) {
  const name = () => props.face?.label || props.activity.label;
  const stage = () => props.activity.stage;
  const needsReview = () => stage() === "review" || stage() === "failed";
  const shortStatus = () => {
    if (stage() === "checking") return locale() === "ja" ? "受付確認中" : "Checking";
    if (stage() === "refreshing") return installActivityLabel("refreshing", locale());
    if (stage() === "preparing") return locale() === "ja" ? "準備中" : "Preparing";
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
        aria-label={name() + " · " + installActivityLabel(stage(), locale())}>
        <span class="av-tile-face">
          <AppFace
            name={name()}
            iconUrl={props.face?.iconUrl}
            class="av-tile-icon"
            imageFrameClass="av-tile-icon-image"
            imageClass="av-tile-image"
            monogramFrameClass="av-tile-k-default"
            monogramClass="av-tile-mono"
          />
          <Show when={!needsReview()}><span class="av-install-indicator" aria-hidden="true" /></Show>
        </span>
        <span class="av-tile-label">
          <span class="av-tile-name">{name()}</span>
          <span class="av-tile-state" classList={{ "av-tile-state-warn": needsReview() }} role="status">
            {shortStatus()}
          </span>
        </span>
      </a>
    </li>
  );
}
