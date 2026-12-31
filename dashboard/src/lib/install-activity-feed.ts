import { batch, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import { installConfigSourceCoordinateMatches, normalizeInstallConfigSourcePath } from "takosumi-contract";
import type { InstallActivityOwner } from "./install-activity.ts";
import { hasInstallActivity, INSTALL_ACTIVITY_PREFIX } from "./install-activity-key.ts";
import { failedRouteModule, routeModule } from "./route-module.ts";

export type InstallActivityStage = "checking" | "preparing" | "setup" | "review" | "installing" | "refreshing" | "failed";
export interface VerifiedInstallActivity {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly capsuleId?: string;
  readonly source: { readonly url: string; readonly path: string; readonly ref: string };
  readonly modulePath?: string;
  readonly label: string;
  readonly stage: InstallActivityStage;
  /** A verified input sheet can be opened by GET. Never an instruction to continue. */
  readonly awaitingInputs?: true;
  readonly href: string;
}

type Reader = typeof import("./install-activity-reader.ts");
const loadReader = routeModule(() => import("./install-activity-reader.ts"));

/** Only retry the exact same-origin reader chunk observed in Vite's preload. */
function readerRecoveryUrl(error: unknown): string | undefined {
  const observed = failedRouteModule(error);
  if (!observed || typeof location === "undefined") return;
  const url = new URL(observed);
  if (url.origin !== location.origin || url.search || url.hash ||
    !/^\/assets\/install-activity-reader-[\w-]{8}\.js$/u.test(url.pathname)) return;
  return url.href;
}

/** Keep the status reader, storage digests and polling off the initial
 * Home/Store path when there are no submitted installs in this browser. */
export function createInstallActivityFeed(
  owner: Accessor<InstallActivityOwner>,
  sessionCheck: () => () => boolean,
  enabled: Accessor<boolean> = () => true,
) {
  const [reader, setReader] = createSignal<Reader>();
  const [loading, setLoading] = createSignal(false);
  const [unavailable, setUnavailable] = createSignal(false);
  const feed = createMemo(() => reader()?.followInstallActivity(owner, sessionCheck, enabled));
  let retryReaderImport: (() => void) | undefined;
  createEffect(() => {
    if (reader()) return;
    if (!enabled()) {
      setUnavailable(false);
      return;
    }
    setUnavailable(false);
    let retired = false;
    let pending = false;
    let recoveryAsset: string | undefined;
    let recoveryNumber = 0;
    let recoveryAttempted = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const start = (explicit = false) => {
      if (pending || (!explicit && recoveryAttempted) || document.hidden || !hasInstallActivity()) return;
      pending = true;
      setLoading(true);
      const recovering = Boolean(recoveryAsset);
      if (recovering) recoveryAttempted = true;
      const request: Promise<Reader> = recoveryAsset
        ? import(/* @vite-ignore */ `${recoveryAsset}?install-activity-retry=${++recoveryNumber}`)
        : loadReader();
      void request.then((module) => {
        if (!retired) batch(() => { setReader(module); setLoading(false); setUnavailable(false); });
      }, (error: unknown) => {
        pending = false;
        if (retired) return;
        const hasPointers = hasInstallActivity();
        if (recovering || explicit) {
          batch(() => {
            setLoading(false);
            setUnavailable(hasPointers);
          });
          return;
        }
        recoveryAsset = readerRecoveryUrl(error);
        if (hasPointers && recoveryAsset && navigator.onLine !== false) {
          // One bounded retry. A failed module URL is cached by the browser;
          // a new query makes it a new request after a transient 503.
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            start();
            if (!pending) batch(() => { setUnavailable(hasInstallActivity()); setLoading(false); });
          }, 1_000);
        } else {
          batch(() => {
            setLoading(false);
            setUnavailable(hasPointers);
          });
        }
      });
    };
    const changed = (event: StorageEvent) => {
      if (event.key !== null && !event.key.startsWith(INSTALL_ACTIVITY_PREFIX)) return;
      if (!hasInstallActivity()) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
        batch(() => { setLoading(false); setUnavailable(false); });
        return;
      }
      if (event.newValue) start();
    };
    const online = () => start();
    const retryImport = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      recoveryAttempted = false;
      start(true);
    };
    retryReaderImport = retryImport;
    window.addEventListener("storage", changed);
    window.addEventListener("online", online);
    const visible = () => { if (!document.hidden) start(); };
    document.addEventListener("visibilitychange", visible);
    onCleanup(() => {
      retired = true;
      clearTimeout(retryTimer);
      setLoading(false);
      window.removeEventListener("storage", changed);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", visible);
      if (retryReaderImport === retryImport) retryReaderImport = undefined;
    });
    start();
  });
  const retry = (url?: string) => {
    if (!enabled() || loading()) return;
    const active = feed();
    if (active) {
      active.retry(url);
      return;
    }
    if (!hasInstallActivity()) {
      setUnavailable(false);
      return;
    }
    // An explicit user retry may exceed the single automatic chunk recovery.
    // The reader's owner-scope checks still decide which pointers are usable.
    setUnavailable(true);
    retryReaderImport?.();
  };
  return {
    activities: () => feed()?.activities() ?? [],
    inventoryChange: () => feed()?.inventoryChange(),
    loading: (url?: string) => loading() || Boolean(feed()?.loading(url)),
    unavailable: (url?: string) => Boolean(enabled() && (unavailable() || feed()?.unavailable(url))),
    retry,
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
    setup: { ja: "設定を続ける", en: "Continue setup" },
    review: { ja: "確認が必要です", en: "Confirmation needed" },
    installing: { ja: "インストール中", en: "Installing" },
    refreshing: { ja: "一覧を更新中", en: "Refreshing" },
    failed: { ja: "状況を確認", en: "Check status" },
  } as const;
  return labels[stage][locale];
}
