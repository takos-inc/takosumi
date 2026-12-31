import { installedAppSourceIsMatchable, type StableSourceTagResolutionResponse } from "takosumi-contract";
import { BASE, controlFetch } from "../../lib/control-api-core.ts";
import { ControlApiError } from "../../lib/control-api-error.ts";

async function readTags(
  repositoryUrl: string,
  currentCommit: string,
  metadataOnly: boolean,
): Promise<StableSourceTagResolutionResponse> {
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
  return await controlFetch<StableSourceTagResolutionResponse>(`${BASE}/source-ref-resolutions`, {
    method: "POST",
    cache: "no-store",
    body: {
      url: parsed.toString(),
      currentCommit: currentCommit.toLowerCase(),
      ...(metadataOnly ? { metadataOnly: true } : {}),
    },
  });
}

/** An explicit check on installations where looking up Git tags may start a Runner. */
export async function resolvePinnedStableRevisionTarget(
  repositoryUrl: string,
  currentCommit: string,
): Promise<string> {
  return pinnedStableRevisionTarget(currentCommit, await readTags(repositoryUrl, currentCommit, false));
}

export type PublishedTag = { readonly tag: string; readonly commit: string };

export type StableReleaseCheck =
  | { readonly status: "checking" | "failed" }
  | { readonly status: "manual"; readonly published?: PublishedTag }
  | { readonly status: "current"; readonly currentTag: string }
  | { readonly status: "available"; readonly currentTag: string; readonly tag: string; readonly commit: string };

/** Only used in the open Version pane. Never retry with a mode that can start compute. */
export async function checkPinnedStableRelease(
  repositoryUrl: string,
  currentCommit: string,
  ref: string = currentCommit.toLowerCase(),
): Promise<StableReleaseCheck> {
  try {
    const tags = await readTags(repositoryUrl, currentCommit, true);
    if (!stableVersion(tags.tag) || typeof tags.commit !== "string" ||
      !/^[0-9a-f]{40}$/iu.test(tags.commit)) return { status: "failed" };
    if (tags.currentTag === undefined && tags.newerThanCurrent === undefined) {
      // A tag on a different commit has no proven ordering relative to this
      // installation. Offer it only as an explicit choice for a pinned SHA.
      const commit = tags.commit.toLowerCase();
      if (ref === currentCommit.toLowerCase() && commit !== currentCommit.toLowerCase()) {
        return { status: "manual", published: { tag: tags.tag, commit } };
      }
      return { status: "manual" };
    }
    if (!tags.currentTag) return { status: "failed" };
    // A tag that moved, disappeared or no longer identifies this exact
    // installation must never transfer the user's approval to another commit.
    if (ref !== currentCommit.toLowerCase() && ref !== tags.currentTag) return { status: "manual" };
    if (tags.newerThanCurrent === false && tags.commit.toLowerCase() === currentCommit.toLowerCase() &&
      tags.tag === tags.currentTag && stableVersion(tags.currentTag)) {
      return { status: "current", currentTag: tags.currentTag };
    }
    const commit = pinnedStableRevisionTarget(currentCommit, tags);
    return { status: "available", currentTag: tags.currentTag, tag: tags.tag, commit };
  } catch {
    return { status: "failed" };
  }
}

function stableVersion(tag: string | undefined): readonly bigint[] | undefined {
  const match = typeof tag === "string" && tag.length < 256 &&
    /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.exec(tag);
  return match ? [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)] : undefined;
}

/** An installed SHA can follow stable releases only when the same tag read proves its version. */
export function pinnedStableRevisionTarget(
  currentCommit: string,
  resolved: StableSourceTagResolutionResponse,
): string {
  const currentVersion = stableVersion(resolved.currentTag);
  if (!currentVersion) {
    throw new ControlApiError(409, "revision_release_unverifiable", "The installed commit has no comparable stable release tag.");
  }
  const latestVersion = stableVersion(resolved.tag);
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
