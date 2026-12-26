import { expect, test } from "bun:test";

import { resolveHighestStableSemverTag } from "../../runner/entrypoint.ts";

test("stable tag resolver chooses the highest release and peels annotated tags", () => {
  const tag = resolveHighestStableSemverTag(`
1111111111111111111111111111111111111111 refs/tags/v1.2.3
2222222222222222222222222222222222222222 refs/tags/v1.2.3^{}
3333333333333333333333333333333333333333 refs/tags/2.0.0-rc.1
4444444444444444444444444444444444444444 refs/tags/1.12.0
`);
  expect(tag).toEqual({
    tag: "1.12.0",
    commit: "4444444444444444444444444444444444444444",
  });

  expect(
    resolveHighestStableSemverTag(
      "1111111111111111111111111111111111111111 refs/tags/v1.2.3\n2222222222222222222222222222222222222222 refs/tags/v1.2.3^{}\n",
    ),
  ).toEqual({
    tag: "v1.2.3",
    commit: "2222222222222222222222222222222222222222",
  });
});

test("stable tag resolver compares the installed commit against peeled and lightweight releases", () => {
  const refs = `
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v1.2.0
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v1.2.0^{}
cccccccccccccccccccccccccccccccccccccccc refs/tags/v1.3.0
dddddddddddddddddddddddddddddddddddddddd refs/tags/v1.4.0
`;
  expect(resolveHighestStableSemverTag(refs, "b".repeat(40))).toEqual({
    tag: "v1.4.0", commit: "d".repeat(40), currentTag: "v1.2.0", newerThanCurrent: true,
  });
  expect(resolveHighestStableSemverTag(refs, "c".repeat(40))).toEqual({
    tag: "v1.4.0", commit: "d".repeat(40), currentTag: "v1.3.0", newerThanCurrent: true,
  });
  expect(resolveHighestStableSemverTag(refs, "d".repeat(40))).toEqual({
    tag: "v1.4.0", commit: "d".repeat(40), currentTag: "v1.4.0", newerThanCurrent: false,
  });
  expect(resolveHighestStableSemverTag(refs, "e".repeat(40))).toEqual({
    tag: "v1.4.0", commit: "d".repeat(40),
  });
  expect(() => resolveHighestStableSemverTag(refs, "HEAD")).toThrow(/immutable Git commit/u);
});

test("stable tag resolver fails when a normalized version is ambiguous", () => {
  expect(() =>
    resolveHighestStableSemverTag(
      "1111111111111111111111111111111111111111 refs/tags/v1.2.3\n2222222222222222222222222222222222222222 refs/tags/1.2.3\n",
    ),
  ).toThrow(/ambiguous.*1\.2\.3.*v1\.2\.3/u);
  expect(() => resolveHighestStableSemverTag("")).toThrow(
    /no stable SemVer tag/u,
  );
  expect(() =>
    resolveHighestStableSemverTag(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v2.0.0\n1111111111111111111111111111111111111111 refs/tags/v1.2.3\n2222222222222222222222222222222222222222 refs/tags/1.2.3\n",
    ),
  ).toThrow(/ambiguous.*1\.2\.3.*v1\.2\.3/u);
});
