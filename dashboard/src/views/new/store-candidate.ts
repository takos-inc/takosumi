/** Only the operator build supplies candidates. A listing cannot provide a ref. */
function matchingReview(
  config: string | undefined,
  origin: string,
  store: { base: string; listingId: string } | undefined,
  git: string | undefined,
  modulePath: string | undefined,
  sourcePath: string,
): { commit: string; tag?: unknown } | undefined {
  if (!config || !store || !git || !modulePath || sourcePath !== ".") return;
  try {
    const rule = JSON.parse(config);
    if (rule.origin !== origin || rule.store !== store.base || !Array.isArray(rule.candidates)) return;
    const matches = rule.candidates.filter((item: Record<string, unknown>) =>
      item?.listing === store.listingId && item.git === git && item.path === modulePath);
    if (matches.length === 1 && typeof matches[0].commit === "string" &&
      /^[a-f0-9]{40}$/u.test(matches[0].commit)) return { commit: matches[0].commit, tag: matches[0].tag };
  } catch {
    // Invalid optional configuration cannot select a version.
  }
}

export function storeCandidate(...args: Parameters<typeof matchingReview>): string | undefined {
  return matchingReview(...args)?.commit;
}

/** A stable review never sets the requested ref. Resolve the latest tag
 * normally and compare both fields before sending a paid install. */
export function storeRelease(...args: Parameters<typeof matchingReview>) {
  const release = matchingReview(...args);
  if (!release || typeof release.tag !== "string" ||
    !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(release.tag)) return;
  return { tag: release.tag, commit: release.commit };
}
