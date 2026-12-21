/** Only the operator build supplies candidates. A listing cannot provide a ref. */
export function storeCandidate(
  config: string | undefined,
  origin: string,
  store: { base: string; listingId: string } | undefined,
  git: string | undefined,
  modulePath: string | undefined,
  sourcePath: string,
): string | undefined {
  if (!config || !store || !git || !modulePath || sourcePath !== ".") return;
  try {
    const rule = JSON.parse(config);
    if (rule.origin !== origin || rule.store !== store.base || !Array.isArray(rule.candidates)) return;
    const matches = rule.candidates.filter((item: Record<string, unknown>) =>
      item?.listing === store.listingId && item.git === git && item.path === modulePath);
    if (matches.length === 1 && typeof matches[0].commit === "string" &&
      /^[a-f0-9]{40}$/u.test(matches[0].commit)) return matches[0].commit;
  } catch {
    // Invalid optional configuration cannot select a version.
  }
}
