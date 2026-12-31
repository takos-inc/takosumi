export const IMMUTABLE_COMMIT = /^[0-9a-f]{40}$/iu;

/** Ref names compare exactly; full commit ids compare without case. */
export function sameGitName(left: string, right: string): boolean {
  return (
    left === right ||
    (IMMUTABLE_COMMIT.test(left) &&
      IMMUTABLE_COMMIT.test(right) &&
      left.toLowerCase() === right.toLowerCase())
  );
}
