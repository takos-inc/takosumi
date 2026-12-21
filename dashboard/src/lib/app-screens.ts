import type { CapsuleAppScreen, CapsuleAppView } from "takosumi-contract";

/** Removal failures can still have screens from before teardown. */
export function removalPending(view: Pick<CapsuleAppView, "uninstall" | "problems" | "latestRun">): boolean {
  return Boolean(view.uninstall.scheduled) ||
    view.problems.some((problem) => problem.code === "uninstall_blocked" || problem.code === "uninstall_failed") ||
    (view.latestRun?.status === "failed" &&
      (view.latestRun.type === "destroy_plan" || view.latestRun.type === "destroy_apply"));
}

/** What a person needs to know about an installed app at a glance. */
export type AppState =
  | "installing"
  | "ready"
  | "update_available"
  | "needs_attention"
  | "uninstalling"
  | "stopped";

/** Home order: what needs the person first, then alphabetical. */
export function appStateRank(state: AppState): number {
  switch (state) {
    case "needs_attention":
      return 0;
    case "update_available":
      return 1;
    case "installing":
      return 2;
    case "uninstalling":
      return 3;
    case "stopped":
      return 4;
    case "ready":
      return 5;
  }
}

/** One screen the page may open, with the native clients it declares. */
export interface OpenableAppScreen {
  readonly name?: string;
  /** Display metadata retained for the Home icon, never a launch target. */
  readonly icon?: string;
  readonly url: string;
  readonly interfaceId: string;
  /** The server-verified `clients` (lib/open-routing.ts re-checks them). */
  readonly clients?: CapsuleAppScreen["clients"];
}

function isSafeHttpScreenUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const raw = value.trim();
  if (!raw || /[\r\n\0]/u.test(raw) || !/^https?:\/\//iu.test(value)) return false;
  try {
    const protocol = new URL(raw).protocol.toLowerCase();
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * The screens the page may link to: the server already checked each launch
 * URL; the page checks it again like every other link it renders, keeping
 * only absolute http(s) URLs.
 */
export function openableScreens(
  screens: readonly CapsuleAppScreen[],
): readonly OpenableAppScreen[] {
  return screens
    .filter((screen) => isSafeHttpScreenUrl(screen.url))
    .map((screen) => ({
      ...(screen.title ? { name: screen.title } : {}),
      ...(screen.icon ? { icon: screen.icon.kind === "image" ? screen.icon.url : screen.icon.glyph } : {}),
      url: screen.url,
      interfaceId: screen.interfaceId,
      ...(screen.clients ? { clients: screen.clients } : {}),
    }));
}
