import { expect, test } from "bun:test";
import { pinnedStableRevisionTarget, resolvePinnedStableRevisionTarget } from "../../../../dashboard/src/views/app/pinned-stable-revision.ts";

const installed = "a".repeat(40);
const candidate = "b".repeat(40);

test("a newer stable release prepares only its immutable commit for review", () => {
  expect(pinnedStableRevisionTarget(installed, {
    tag: "v2.0.0", commit: candidate.toUpperCase(), currentTag: "v1.9.9", newerThanCurrent: true,
  })).toBe(candidate);
});

test("same, older, untagged and inconsistent candidates never become revision targets", () => {
  for (const resolved of [
    { tag: "v2.0.0", commit: installed, currentTag: "v2.0.0", newerThanCurrent: false },
    { tag: "v1.8.0", commit: candidate, currentTag: "v1.9.0", newerThanCurrent: false },
  ]) {
    expect(() => pinnedStableRevisionTarget(installed, resolved))
      .toThrow();
  }
  expect(() => pinnedStableRevisionTarget(installed, { tag: "v2.0.0", commit: candidate }))
    .toThrow();
  expect(() => pinnedStableRevisionTarget(installed, {
    tag: "v1.8.0", commit: candidate, currentTag: "v1.9.0", newerThanCurrent: true,
  })).toThrow();
  expect(() => pinnedStableRevisionTarget(installed, {
    tag: "v2.0.0", commit: "HEAD", currentTag: "v1.9.0", newerThanCurrent: true,
  })).toThrow();
});

test("a version check sends the adopted SHA on the account read and returns only the new SHA", async () => {
  const previous = globalThis.fetch;
  const requests: { url: string; method: string; cache?: RequestCache }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? "GET", ...(init?.cache ? { cache: init.cache } : {}) });
    return Response.json({ tag: "v1.1.0", commit: candidate,
      currentTag: "v1.0.0", newerThanCurrent: true });
  }) as typeof fetch;
  try {
    expect(await resolvePinnedStableRevisionTarget("https://example.test/app.git", installed)).toBe(candidate);
    expect(requests).toEqual([{
      url: `/api/v1/source-ref-resolutions?url=https%3A%2F%2Fexample.test%2Fapp.git&currentCommit=${installed}`,
      method: "GET", cache: "no-store",
    }]);
  } finally {
    globalThis.fetch = previous;
  }
});
