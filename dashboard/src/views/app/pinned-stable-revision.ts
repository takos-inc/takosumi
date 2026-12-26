import { installedAppSourceIsMatchable, type StableSourceTagResolutionResponse } from "takosumi-contract";
import { BASE, controlFetch } from "../../lib/control-api-core.ts";
import { ControlApiError } from "../../lib/control-api-error.ts";

/** A user-initiated Git read; never fan this out across Store inventory rows. */
export async function resolvePinnedStableRevisionTarget(
  repositoryUrl: string,
  currentCommit: string,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(repositoryUrl);
  } catch {
    throw new ControlApiError(400, "invalid_request", "A public HTTPS Git URL is required.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash ||
    !installedAppSourceIsMatchable(repositoryUrl) || !/^[0-9a-f]{40}$/iu.test(currentCommit)) {
    throw new ControlApiError(400, "invalid_request", "A public HTTPS Git URL and installed commit are required.");
  }
  const query = new URLSearchParams({ url: parsed.toString(), currentCommit: currentCommit.toLowerCase() });
  const resolved = await controlFetch<StableSourceTagResolutionResponse>(
    `${BASE}/source-ref-resolutions?${query}`, { cache: "no-store" },
  );
  return pinnedStableRevisionTarget(currentCommit, resolved);
}

/** An installed SHA can follow stable releases only when the same tag read proves its version. */
export function pinnedStableRevisionTarget(
  currentCommit: string,
  resolved: StableSourceTagResolutionResponse,
): string {
  const version = (tag: string | undefined): readonly bigint[] | undefined => {
    const match = tag && /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.exec(tag);
    return match ? [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)] : undefined;
  };
  const currentVersion = version(resolved.currentTag);
  if (!currentVersion) {
    throw new ControlApiError(409, "revision_release_unverifiable", "The installed commit has no comparable stable release tag.");
  }
  const latestVersion = version(resolved.tag);
  if (!latestVersion || !/^[0-9a-f]{40}$/iu.test(resolved.commit) ||
    !/^[0-9a-f]{40}$/iu.test(currentCommit) || typeof resolved.newerThanCurrent !== "boolean") {
    throw new ControlApiError(502, "invalid_stable_source_tag_response", "Stable source tag comparison is invalid.");
  }
  const newer = latestVersion.some((part, index) =>
    part > currentVersion[index]! && latestVersion.slice(0, index).every((earlier, i) => earlier === currentVersion[i]));
  if (resolved.newerThanCurrent && !newer) {
    throw new ControlApiError(502, "invalid_stable_source_tag_response", "Stable source tag comparison is inconsistent.");
  }
  if (!resolved.newerThanCurrent || !newer || resolved.commit.toLowerCase() === currentCommit.toLowerCase()) {
    throw new ControlApiError(409, "revision_already_current", "This app already runs the latest stable version.");
  }
  return resolved.commit.toLowerCase();
}
