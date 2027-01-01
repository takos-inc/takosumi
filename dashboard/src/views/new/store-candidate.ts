import { normalizeInstallConfigSourceUrl } from "takosumi-contract";

/** Only the operator build supplies candidates. A listing cannot provide a ref. */
function matchingReview(
  config: string | undefined,
  origin: string,
  store: { base: string; listingId: string } | undefined,
  git: string | undefined,
  modulePath: string | undefined,
  sourcePath: string,
): { commit: string; tag?: unknown; installerMcp?: boolean } | undefined {
  if (!config || !store || !git || !modulePath || sourcePath !== ".") return;
  try {
    const rule = JSON.parse(config);
    if (rule.origin !== origin || rule.store !== store.base || !Array.isArray(rule.candidates)) return;
    const matches = rule.candidates.filter((item: Record<string, unknown>) =>
      item?.listing === store.listingId && item.git === git && item.path === modulePath);
    if (matches.length === 1 && typeof matches[0].commit === "string" &&
      /^[a-f0-9]{40}$/u.test(matches[0].commit)) return {
        commit: matches[0].commit, tag: matches[0].tag,
        ...(matches[0].installerMcp === true ? { installerMcp: true } : {}),
      };
  } catch {
    // Invalid optional configuration cannot select a version.
  }
}

export function storeCandidate(...args: Parameters<typeof matchingReview>) {
  const candidate = matchingReview(...args);
  if (!candidate) return;
  return { commit: candidate.commit, installerMcp: candidate.installerMcp === true };
}

/** A stable review never sets the requested ref. Resolve the latest tag
 * normally and compare both fields before sending a paid install. */
export function storeRelease(...args: Parameters<typeof matchingReview>) {
  const release = matchingReview(...args);
  if (!release || typeof release.tag !== "string" ||
    !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(release.tag)) return;
  return { tag: release.tag, commit: release.commit, installerMcp: release.installerMcp === true };
}

/** Whether the operator reviewed a release of this repository. It decides a
 * notice only, never what may be installed. */
export function reviewedRepository(
  config: string | undefined,
  origin: string,
  git: string | undefined,
): boolean {
  if (!config || !git) return false;
  try {
    const rule = JSON.parse(config);
    return rule.origin === origin && Array.isArray(rule.candidates) &&
      rule.candidates.some((item: Record<string, unknown>) =>
        typeof item?.git === "string" &&
        normalizeInstallConfigSourceUrl(item.git) === normalizeInstallConfigSourceUrl(git));
  } catch {
    return false;
  }
}
