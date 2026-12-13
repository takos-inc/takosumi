import { useNavigate } from "@solidjs/router";
import { currentSessionCheck } from "../views/account/lib/session.ts";
import { safeInstalledAppIcon } from "./control-api.ts";
import type { VerifiedInstallActivity } from "./install-activity-feed.ts";
import { randomUuid } from "./random-uuid.ts";
import { useTabBrowse } from "./tab-browse.ts";
import { currentWorkspaceId } from "./workspace-state.ts";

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
