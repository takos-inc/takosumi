import { batch, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import { installConfigSourceCoordinateMatches, normalizeInstallConfigSourcePath } from "takosumi-contract";
import type { InstallActivityOwner } from "./install-activity.ts";
import { hasInstallActivity, INSTALL_ACTIVITY_PREFIX } from "./install-activity-key.ts";

export type InstallActivityStage = "checking" | "preparing" | "review" | "installing" | "refreshing" | "failed";
export interface VerifiedInstallActivity {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly capsuleId?: string;
  readonly source: { readonly url: string; readonly path: string; readonly ref: string };
  readonly modulePath?: string;
  readonly label: string;
  readonly stage: InstallActivityStage;
  readonly href: string;
}

type Reader = typeof import("./install-activity-reader.ts");

/** Keep the status reader, storage digests and polling off the initial
 * Home/Store path when there are no submitted installs in this browser. */
export function createInstallActivityFeed(
  owner: Accessor<InstallActivityOwner>,
  sessionCheck: () => () => boolean,
  enabled: Accessor<boolean> = () => true,
) {
  const [reader, setReader] = createSignal<Reader>();
  const [loading, setLoading] = createSignal(false);
  const feed = createMemo(() => reader()?.followInstallActivity(owner, sessionCheck, enabled));
  createEffect(() => {
    if (reader() || !enabled()) return;
    let retired = false;
    let pending = false;
    const start = () => {
      if (pending || !hasInstallActivity()) return;
      pending = true;
      setLoading(true);
      void import("./install-activity-reader.ts").then((module) => {
        if (!retired) batch(() => { setReader(module); setLoading(false); });
      }, () => {
        pending = false;
        if (!retired) setLoading(false);
      });
    };
    const changed = (event: StorageEvent) => {
      if (event.key?.startsWith(INSTALL_ACTIVITY_PREFIX) && event.newValue) start();
    };
    window.addEventListener("storage", changed);
    window.addEventListener("online", start);
    onCleanup(() => {
      retired = true;
      setLoading(false);
      window.removeEventListener("storage", changed);
      window.removeEventListener("online", start);
    });
    start();
  });
  return {
    activities: () => feed()?.activities() ?? [],
    inventoryChange: () => feed()?.inventoryChange(),
    loading: () => loading() || Boolean(feed()?.loading()),
  };
}

export function installActivityMatchesSource(
  activity: VerifiedInstallActivity,
  source: { readonly url: string; readonly path?: string; readonly sourcePath?: string; readonly ref?: string },
): boolean {
  if (source.ref && source.ref !== activity.source.ref) return false;
  return installConfigSourceCoordinateMatches(activity.source, { url: source.url, path: source.sourcePath ?? "." }) &&
    normalizeInstallConfigSourcePath(activity.modulePath ?? ".") === normalizeInstallConfigSourcePath(source.path ?? ".");
}

export function installActivityLabel(stage: InstallActivityStage, locale: "ja" | "en"): string {
  const labels = {
    checking: { ja: "受付確認中", en: "Checking request" },
    preparing: { ja: "準備中", en: "Preparing" },
    review: { ja: "確認が必要です", en: "Confirmation needed" },
    installing: { ja: "インストール中", en: "Installing" },
    refreshing: { ja: "一覧を更新中", en: "Refreshing" },
    failed: { ja: "状況を確認", en: "Check status" },
  } as const;
  return labels[stage][locale];
}
