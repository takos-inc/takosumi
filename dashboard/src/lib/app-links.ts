/**
 * Where an installed app lives in the dashboard (TASK-0115 Phase 3a).
 *
 * `/apps/:id` is the one canonical URL of an installed app's page. Its
 * sections are plain fragments (`#settings`, `#history`, `#danger` …) that
 * the page honors on load, so an old tab route, a notification or another
 * page can link straight to the part it means. Older app URLs
 * (`/workloads/:id[/:tab]`, `/services/:id`, `/capsules/:id`, `/new?capsule=`)
 * redirect here.
 */

import { isCanonicalRepositoryDirectoryPath } from "takosumi-contract";
import { parseInstallLinkName } from "./install-link.ts";
export {
  APP_PAGE_SECTIONS,
  type AppPageSection,
  appPageHref,
  appPageSectionFromHash,
  appPathForSignIn,
  isSameAppPaneNavigation,
  legacyAppTabSection,
  legacyInstallLocatorCapsuleId,
  matchesAppPagePath,
  resolveLegacyAppUrl,
  uninstallConnectionsHref,
  uninstallReturnHref,
} from "./app-url.ts";

/**
 * The install page of one unfinished install attempt. It shows that attempt
 * as it stands (reading, the sheet, the review) and continues from there.
 */
export function installAttemptHref(installPlanId: string): string {
  if (!/^gip_[a-f0-9]{16}$/u.test(installPlanId)) throw new TypeError("Invalid install attempt id");
  return `/new?installPlan=${installPlanId}`;
}

/**
 * The install page for installing an uninstalled app again: its Git
 * repository, the ref it last ran, its Source subtree and module path
 * pre-filled, nothing started. Without a known https repository it is the
 * store. A ref is carried only when it is known (never the Source's default
 * ref in its place).
 */
export function reinstallHref(input: {
  readonly repositoryUrl?: string;
  readonly ref?: string;
  /** Git subtree the Source syncs. */
  readonly sourcePath?: string;
  /** OpenTofu module path inside that subtree. */
  readonly path?: string;
  readonly name?: string;
}): string {
  const url = credentialFreeHttpsUrl(input.repositoryUrl);
  if (!url) return "/new";
  const params = new URLSearchParams({ git: url });
  const ref = input.ref?.trim();
  if (ref && ref.length <= 512) params.set("ref", ref);
  const sourcePath = input.sourcePath?.trim();
  if (sourcePath && isCanonicalRepositoryDirectoryPath(sourcePath)) params.set("sourcePath", sourcePath);
  const path = input.path?.trim();
  if (path && isCanonicalRepositoryDirectoryPath(path)) params.set("path", path);
  const name = parseInstallLinkName(input.name?.trim() ?? null);
  if (name) params.set("name", name);
  return `/new?${params.toString()}`;
}

/**
 * An https Git URL with any user info, query and fragment removed, so no
 * credential embedded in a stored URL (`user:token@`, `?access_token=`) can
 * reach a link.
 */
function credentialFreeHttpsUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
