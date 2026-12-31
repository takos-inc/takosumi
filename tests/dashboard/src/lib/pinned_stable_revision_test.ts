import { expect, test } from "bun:test";
import { checkPinnedStableRelease, pinnedStableRevisionTarget, resolvePinnedStableRevisionTarget } from "../../../../dashboard/src/views/app/pinned-stable-revision.ts";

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
  const requests: { url: string; method: string; cache?: RequestCache; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? "GET",
      ...(init?.cache ? { cache: init.cache } : {}), body: JSON.parse(String(init?.body)) });
    return Response.json({ tag: "v1.1.0", commit: candidate,
      currentTag: "v1.0.0", newerThanCurrent: true });
  }) as typeof fetch;
  try {
    expect(await resolvePinnedStableRevisionTarget("https://example.test/app.git", installed)).toBe(candidate);
    expect(requests).toEqual([{
      url: "/api/v1/source-ref-resolutions", method: "POST", cache: "no-store",
      body: { url: "https://example.test/app.git", currentCommit: installed },
    }]);
  } finally {
    globalThis.fetch = previous;
  }
});

test("free discovery never falls back to a job after refusal or an unverified tag", async () => {
  const previous = globalThis.fetch;
  const repository = "https://example.test/app.git";
  const tag = { tag: "v1.1.0", commit: candidate };
  const current = { currentTag: "v1.0.0", newerThanCurrent: true };
  let calls = 0;
  try {
    const responses = [
      Response.json({ error: "metadata_only_unavailable" }, { status: 409 }),
      Response.json(tag),
      Response.json(tag),
      Response.json({ ...tag, commit: installed }),
      Response.json({}),
      Response.json({ ...tag, ...current, newerThanCurrent: false }),
      Response.json({ ...tag, ...current, commit: installed }),
      Response.json({ ...tag, ...current }),
      Response.json({ ...tag, ...current }),
      Response.json({ ...tag, ...current }),
      Response.json({ ...current, tag: current.currentTag, commit: installed, newerThanCurrent: false }),
    ];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("/api/v1/source-ref-resolutions");
      expect(init?.method).toBe("POST");
      expect(init?.cache).toBe("no-store");
      expect(JSON.parse(String(init?.body))).toEqual({ url: repository, currentCommit: installed, metadataOnly: true });
      return responses[calls++]!;
    }) as typeof fetch;
    expect(await checkPinnedStableRelease(repository, installed)).toEqual({ status: "failed" });
    expect(await checkPinnedStableRelease(repository, installed)).toEqual({ status: "manual", published: tag });
    expect(await checkPinnedStableRelease(repository, installed, "v1.0.0")).toEqual({ status: "manual" });
    expect(await checkPinnedStableRelease(repository, installed)).toEqual({ status: "manual" });
    for (let invalid = 0; invalid < 3; invalid++) {
      expect(await checkPinnedStableRelease(repository, installed)).toEqual({ status: "failed" });
    }
    expect(await checkPinnedStableRelease(repository, installed))
      .toEqual({ status: "available", currentTag: current.currentTag, ...tag });
    expect(await checkPinnedStableRelease(repository, installed, "v1.0.0"))
      .toEqual({ status: "available", currentTag: current.currentTag, ...tag });
    expect(await checkPinnedStableRelease(repository, installed, "v0.9.0")).toEqual({ status: "manual" });
    expect(await checkPinnedStableRelease(repository, installed))
      .toEqual({ status: "current", currentTag: current.currentTag });
    for (const url of ["http://example.test/a", "https://a:b@example.test/a", repository + "?other"]) {
      expect(await checkPinnedStableRelease(url, installed)).toEqual({ status: "failed" });
    }
    expect(calls).toBe(responses.length);
  } finally {
    globalThis.fetch = previous;
  }
});
