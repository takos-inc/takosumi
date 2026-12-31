import { useNavigate } from "@solidjs/router";
import { currentSessionCheck } from "../views/account/lib/session.ts";
import { safeInstalledAppIcon } from "./safe-app-icon.ts";
import type { VerifiedInstallActivity } from "./install-activity-feed.ts";
import { randomUuid } from "./random-uuid.ts";
import { useTabBrowse } from "./tab-browse.ts";
import { currentWorkspaceId } from "./workspace-state.ts";

/** A completed inventory read can win the race with the next progress poll.
 * Suppress a stale progress link only for that exact installed app. An
 * unresolved confirmation or failed job still has an action of its own. */
export function pendingInstallChoices(
  rows: readonly VerifiedInstallActivity[],
  installed: readonly { readonly capsuleId: string; readonly state: string }[],
) {
  if (!rows.length || !installed.length) return rows;
  return rows.filter(row => row.stage === "setup" || row.stage === "review" || row.stage === "failed" || !row.capsuleId ||
    !installed.some(app => app.capsuleId === row.capsuleId && app.state === "installed"));
}

/** Retain only the clicked presentation under this account's shell. The
 * history entry knows a tab and an opaque key, never a name or image URL. */
export function useOpenActivity(origin: "home" | "store") {
  const navigate = useNavigate();
  const browse = useTabBrowse(undefined);
  return (activity: VerifiedInstallActivity, label: string, iconUrl?: string, homeTop?: number) => {
    const key = randomUuid();
    const sessionIsCurrent = currentSessionCheck();
    const workspace = currentWorkspaceId();
    if (browse) browse.memory.activity = {
      key, activity, label, iconUrl: safeInstalledAppIcon(iconUrl), homeTop,
      isCurrent: () => sessionIsCurrent() && workspace === currentWorkspaceId(),
    };
    navigate(activity.href, { state: { activityOrigin: origin, activityVisit: key } });
  };
}
