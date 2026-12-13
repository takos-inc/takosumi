import { Show, type JSX } from "solid-js";
import { installActivityLabel, type VerifiedInstallActivity } from "../../lib/install-activity-feed.ts";
import { locale } from "../../i18n/index.ts";
import AppFace from "../../components/AppFace.tsx";

/** A pending tile has one destination, the attempt the person submitted. */
export default function HomeInstallTile(props: {
  readonly activity: VerifiedInstallActivity;
  readonly position: JSX.CSSProperties;
}) {
  const stage = () => props.activity.stage;
  const needsReview = () => stage() === "review" || stage() === "failed";
  const shortStatus = () => {
    if (stage() === "checking") return locale() === "ja" ? "受付確認中" : "Checking";
    if (stage() === "preparing") return locale() === "ja" ? "準備中" : "Preparing";
    if (stage() === "review") return locale() === "ja" ? "確認が必要" : "Needs review";
    if (stage() === "failed") return locale() === "ja" ? "要確認" : "Check status";
    return locale() === "ja" ? "インストール中" : "Installing";
  };
  return (
    <li style={props.position} data-testid="home-install-activity">
      <a class="av-tile av-install-tile" href={props.activity.href}
        aria-label={props.activity.label + " · " + installActivityLabel(stage(), locale())}>
        <span class="av-tile-face">
          <AppFace class="av-tile-icon av-tile-k-default" name={props.activity.label} monogramClass="av-tile-mono" />
          <Show when={!needsReview()}><span class="av-install-indicator" aria-hidden="true" /></Show>
        </span>
        <span class="av-tile-label">
          <span class="av-tile-name">{props.activity.label}</span>
          <span class="av-tile-state" classList={{ "av-tile-state-warn": needsReview() }} role="status">
            {shortStatus()}
          </span>
        </span>
      </a>
    </li>
  );
}
