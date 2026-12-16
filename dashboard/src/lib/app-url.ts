/**
 * Lightweight, zero-dependency app URL and route helpers.
 *
 * Kept free of `takosumi-contract` and `install-link.ts` so the startup entry
 * and app shell never pull install-link or handoff parsers onto cold routes.
 */

export const GIT_INSTALL_ENTRY = "/new?entry=git";
export const PROVIDER_CONNECTIONS_PATH = "/connections";

/** Section fragments the app page honors, mapped to their element ids. */
export const APP_PAGE_SECTIONS = {
  attention: "attention",
  /** 「スマホで使う」, which on a phone is where a screen's way of opening is chosen. */
  phone: "phone",
  version: "version",
  settings: "settings",
  connections: "connections",
  links: "links",
  created: "created",
  history: "history",
  sharing: "sharing",
  danger: "danger",
} as const;

export type AppPageSection = keyof typeof APP_PAGE_SECTIONS;

const CAPSULE_LINK_ID = /^cap_[A-Za-z0-9_-]{1,128}$/u;
const UNINSTALL_APP_QUERY = "uninstallApp";

/** A connection setup link may carry only the app's local navigation id. */
export function uninstallConnectionsHref(capsuleId: string): string {
  return CAPSULE_LINK_ID.test(capsuleId)
    ? `/connections?${new URLSearchParams({ [UNINSTALL_APP_QUERY]: capsuleId })}`
    : "/connections";
}

export function uninstallReturnHref(search: string): string | undefined {
  const ids = new URLSearchParams(search).getAll(UNINSTALL_APP_QUERY);
  const capsuleId = ids.length === 1 ? ids[0] : undefined;
  return capsuleId && CAPSULE_LINK_ID.test(capsuleId) ? appPageHref(capsuleId) : undefined;
}

/** The canonical page of one installed app, optionally at one section. */
export function appPageHref(capsuleId: string, section?: AppPageSection): string {
  const path = `/apps/${encodeURIComponent(capsuleId)}`;
  return section ? `${path}#${APP_PAGE_SECTIONS[section]}` : path;
}

/** The router folds the static segment and accepts a single trailing slash.
 * The installed app identifier itself always matches byte for byte. */
export function matchesAppPagePath(pathname: string, capsuleId: string): boolean {
  const expected = appPageHref(capsuleId);
  const prefix = "/apps".length;
  const current = pathname.slice(0, prefix).toLowerCase() + pathname.slice(prefix);
  return current === expected || current === expected + "/";
}

/** The section a location fragment names, if it names one. */
export function appPageSectionFromHash(hash: string): AppPageSection | undefined {
  const name = hash.replace(/^#/u, "");
  return Object.hasOwn(APP_PAGE_SECTIONS, name) ? (name as AppPageSection) : undefined;
}

type AppPaneLocation = Readonly<{ pathname: string; search: string; hash: string }>;

/** Known app sections may follow the app URL through the server-owned sign-in. */
export function appPathForSignIn({ pathname, search, hash }: AppPaneLocation): string {
  const section = /^\/apps\/[^/]+\/?$/u.test(pathname.toLowerCase()) ? appPageSectionFromHash(hash) : undefined;
  return pathname + search + (section === undefined ? "" : `#${section}`);
}

/** Moving between these views keeps the same app page and its form mounted. */
export function isSameAppPaneNavigation(
  capsuleId: string,
  from: AppPaneLocation,
  to: AppPaneLocation,
): boolean {
  const pathname = appPageHref(capsuleId);
  const valid = (hash: string) => hash === "" || (
    hash.startsWith("#") && appPageSectionFromHash(hash) !== undefined
  );
  return from.pathname === pathname && to.pathname === pathname &&
    from.search === to.search && from.hash !== to.hash &&
    valid(from.hash) && valid(to.hash);
}

/**
 * The section an old `/workloads/:id/:tab` (or `/services/…`, `/capsules/…`)
 * tab segment meant. Unknown tabs land on the top of the page.
 */
export function legacyAppTabSection(tab: string | undefined): AppPageSection | undefined {
  switch (tab) {
    case "deploys":
    case "versions":
    case "version":
      return "version";
    case "settings":
    case "config":
      return "settings";
    case "connections":
      return "connections";
    case "resources":
    case "created":
      return "created";
    case "history":
    case "runs":
    case "activity":
      return "history";
    case "danger":
    case "uninstall":
      return "danger";
    default:
      return undefined;
  }
}

/**
 * Where an older app URL lands: `/workloads/:id[/:tab]`, `/services/…`,
 * `/capsules/…` and `/apps/:id/:tab` open the canonical `/apps/:id` (an old
 * tab as its section fragment), and a bare `/new?capsule=<id>` opens that
 * app's page. Anything else is not an older app URL.
 */
export function resolveLegacyAppUrl(pathname: string, search = ""): string | undefined {
  const match = /^\/(workloads|services|capsules|apps)\/([^/]+)(?:\/([^/]+))?\/?$/u.exec(pathname);
  if (match) {
    const [, root, rawId, tab] = match;
    // `/apps/:id` itself is the canonical page, not a redirect.
    if (root === "apps" && tab === undefined) return undefined;
    let id: string;
    try {
      id = decodeURIComponent(rawId!);
    } catch {
      return undefined;
    }
    return appPageHref(id, legacyAppTabSection(tab));
  }
  if (pathname === "/new") {
    const capsuleId = legacyInstallLocatorCapsuleId(search);
    return capsuleId ? appPageHref(capsuleId) : undefined;
  }
  return undefined;
}

/**
 * The app an old `/new?capsule=<id>` link named, when that locator is the
 * whole query. A link that also carries an app handoff or install prefill
 * stays on the install page, which owns those parameters.
 */
export function legacyInstallLocatorCapsuleId(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const keys = [...params.keys()];
  if (keys.length !== 1 || keys[0] !== "capsule") return undefined;
  const id = params.get("capsule") ?? "";
  return CAPSULE_LINK_ID.test(id) ? id : undefined;
}

/**
 * The install page of one unfinished install attempt. It shows that attempt
 * as it stands (reading, the sheet, the review) and continues from there.
 */
export function installAttemptHref(installPlanId: string): string {
  if (!/^gip_[a-f0-9]{16}$/u.test(installPlanId)) throw new TypeError("Invalid install attempt id");
  return `/new?installPlan=${installPlanId}`;
}
